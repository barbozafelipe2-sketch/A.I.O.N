// Operator workstation only. Never imported by a Function or mission worker.
import {execFileSync} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
import {mkdirSync,readFileSync,writeFileSync,renameSync,existsSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import {z} from "zod";
import {operatorTaskState,verifyOperatorBase,verifyOperatorResult} from "./agent-runner-evidence.mjs";

const [mode,file,arg]=process.argv.slice(2);
const id=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const plan=z.object({
  operation:z.string().uuid().toLowerCase(),project:id,
  branch:z.string().regex(/^aion-pilot\/[a-zA-Z0-9_-]{1,80}$/),
  model:z.union([z.string().max(100).regex(/^claude-[a-z0-9.-]*sonnet[a-z0-9.-]*$/),z.enum(["claude-opus-5-5","claude-opus-5-6"])]),
  prompt:z.string().trim().min(1).max(12000),
  referenceCredits:z.number().finite().positive(),
  evidence:z.object({repo:z.string(),baseSha:z.string().regex(/^[a-f0-9]{40}$/),
    files:z.array(z.string().regex(/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/)
      .refine(path=>path.split("/").every(part=>part!=="."&&part!==".."&&part.toLowerCase()!==".git"))).min(1).max(48)}).strict().optional()
}).strict().parse(JSON.parse(readFileSync(file,"utf8")));
const digest=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const hash=digest(plan);
const dir=join(homedir(),".aion","operator",plan.operation);
mkdirSync(dir,{recursive:true,mode:0o700});
const read=name=>JSON.parse(readFileSync(join(dir,name),"utf8"));
function save(name,data,once=false){
  const dest=join(dir,name),tmp=once?dest:dest+"."+randomUUID();
  writeFileSync(tmp,JSON.stringify(data),{mode:0o600,flag:"wx",flush:true});
  if(!once)renameSync(tmp,dest);
}
function cli(action,args){
  const raw=execFileSync("netlify",["agents:"+action,...args,"--project",plan.project,"--json"],
    {encoding:"utf8",timeout:90000,maxBuffer:4*1024*1024,stdio:["ignore","pipe","inherit"],shell:false});
  save(action+".json",{hash,at:new Date().toISOString(),raw});
  return JSON.parse(raw);
}
function bind(task){
  const taskId=id.parse(task.id);
  operatorTaskState(task,taskId,plan);
  if(existsSync(join(dir,"task.json"))){
    const existing=read("task.json");
    if(existing.hash!==hash||existing.taskId!==taskId)throw Error("TASK_CONFLICT");
  }else save("task.json",{hash,taskId},true);
  return taskId;
}
async function run(){
  if(mode==="plan"){
    console.log({hash,project:plan.project,branch:plan.branch,model:plan.model,referenceCredits:plan.referenceCredits,
      evidence:plan.evidence??null,
      warning:"Paid operator pilot. Reference credits are NOT a spending cap. Verify the project/repository link and review the complete prompt before approval."});
    return;
  }
  const prompt="Operator pilot "+plan.operation+". No merge or production publish. "+plan.prompt;
  if(mode==="start"){
    if(arg!=="approve-paid-preview-"+hash)throw Error("EXPLICIT_OPERATOR_APPROVAL_REQUIRED");
    verifyOperatorBase(plan);
    // Never retry creation after a timeout, malformed response or lost local write.
    save("intent.json",{hash,at:new Date().toISOString()},true);
    const task=cli("create",["--agent","claude","--model",plan.model,"--branch",plan.branch,
      "--prompt",prompt]);
    console.log({taskId:bind(task)});
  }
  if(read("intent.json").hash!==hash)throw Error("PLAN_CHANGED");
  if(mode==="recover"){
    if(existsSync(join(dir,"create.json"))){
      const saved=read("create.json");
      if(saved.hash!==hash)throw Error("PLAN_CHANGED");
      try{
        const task=JSON.parse(saved.raw);
        if(id.safeParse(task?.id).success){console.log({taskId:bind(task)});return}
      }catch(e){if(!(e instanceof SyntaxError))throw e}
    }
    // Discover only. Never infer identity from ordering, time or task title.
    const listed=cli("list",[]);
    const rows=z.array(z.object({id,prompt:z.string().optional()})).parse(
      Array.isArray(listed)?listed:listed.tasks);
    const matches=rows.filter(row=>row.prompt===prompt);
    if(matches.length>1)throw Error("AMBIGUOUS_TASK");
    const candidate=arg?id.parse(arg):matches[0]?.id;
    if(!candidate||(matches.length&&matches[0].id!==candidate))throw Error("CHECK_TASK_IN_DASHBOARD");
    const task=cli("show",[candidate]);
    if(task.id!==candidate||task.prompt!==prompt)throw Error("UNVERIFIED_TASK");
    console.log({taskId:bind(task)});
    return;
  }
  const link=read("task.json");
  if(link.hash!==hash)throw Error("PLAN_CHANGED");
  const taskId=id.parse(link.taskId);
  if(mode==="stop"){operatorTaskState(cli("show",[taskId]),taskId,plan);cli("stop",[taskId]);return}
  if(mode==="verify"){
    if(!arg)throw Error("REVIEW_CHECKOUT_REQUIRED");
    const receipt=verifyOperatorResult({plan,task:cli("show",[taskId]),taskId,directory:arg});
    const name="verification-"+receipt.evidenceSha256+".json";
    if(!existsSync(join(dir,name)))save(name,{hash,operation:plan.operation,...receipt},true);
    console.log(receipt);
    return;
  }
  if(!["start","watch","cost"].includes(mode))throw Error("INVALID_COMMAND");
  for(let n=0;n<20;n++){
    const task=cli("show",[taskId]);
    const status=operatorTaskState(task,taskId,plan);
    console.log({taskId,status});
    if(["done","error","cancelled","archived"].includes(status)){
      save("result.json",{hash,taskId,status,task});
      if(mode==="cost"){
        const evidence=z.object({taskId:id,credits:z.number().finite().nonnegative(),
          billingReference:z.string().trim().min(1).max(200)}).strict().parse(JSON.parse(readFileSync(arg,"utf8")));
        if(evidence.taskId!==taskId)throw Error("BILLING_SCOPE");
        save("cost.json",{hash,...evidence,source:"OPERATOR_REPORTED",
          difference:evidence.credits-plan.referenceCredits,settled:false},true);
      }
      return;
    }
    if(mode==="cost")throw Error("TASK_NOT_TERMINAL");
    if(n<19)await wait(30000);
  }
  console.log("Polling paused. Resume with watch. Do not repeat start.");
}
try{await run()}catch(error){
  // Node subprocess exceptions may include the full prompt. CLI stderr is inherited.
  console.error(error?.cmd?"Netlify CLI failure. Check stderr and inspect the existing operation before proceeding.":error.message);
  process.exitCode=1;
}
