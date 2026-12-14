import {createHmac,timingSafeEqual} from "node:crypto";
import {z} from "zod";
import {job,digest,type Job} from "../artifacts/capabilities.js";
import {prepareCodeReview} from "./runner.js";
import {TransportRunner,type RunnerTransport} from "./netlify-runner.js";
type Env=Record<string,string|undefined>;
type RunnerJob=Extract<Job,{kind:"runner"}>;
const proof=z.object({repo:z.string(),branch:z.string(),baseSha:z.string(),merged:z.literal(false),sha:z.string().regex(/^[a-f0-9]{40}$/),
 files:z.array(z.string()).min(1).max(48),diff:z.string().min(1).max(250000),complete:z.literal(true),checks:z.enum(["PASSED","FAILED","NOT_RUN"])}).strict();
const response=z.object({operation:z.string().uuid(),requestHash:z.string().regex(/^[a-f0-9]{64}$/),pr:z.number().int().positive().safe(),
 proof,review:z.enum(["APPROVED","CHANGES_REQUESTED"]),actualMicrousd:z.number().int().nonnegative().safe()}).strict();
export function runnerConfig(env:Env){
  if(env.AION_MISSION_RUNNER_HOMOLOGATED!=="1"||!env.AION_MISSION_RUNNER_URL||!env.AION_MISSION_RUNNER_SECRET||env.AION_MISSION_RUNNER_SECRET.length<32||!env.AION_MISSION_RUNNER_REPO||!env.AION_MISSION_RUNNER_FILES)return null;
  const url=new URL(env.AION_MISSION_RUNNER_URL);
  if(url.protocol!=="https:"||url.username||url.password||url.search||url.hash||url.pathname!=="/v1/jobs")return null;
  const files=z.array(z.string().min(1).max(240)).min(1).max(200).parse(JSON.parse(env.AION_MISSION_RUNNER_FILES));
  const max=Number(env.AION_MISSION_RUNNER_MAX_MICROUSD);
  if(!Number.isSafeInteger(max)||max<1)return null;
  return {url,secret:env.AION_MISSION_RUNNER_SECRET,repo:env.AION_MISSION_RUNNER_REPO,files:new Set(files),max};
}
type Config=NonNullable<ReturnType<typeof runnerConfig>>;
async function bounded(res:Response){
  const reader=res.body?.getReader();if(!reader)throw Error("RUNNER_RESPONSE_MISSING");
  const parts:Uint8Array[]=[];let size=0;
  try{for(;;){const x=await reader.read();if(x.done)break;size+=x.value.length;if(size>400000)throw Error("RUNNER_RESPONSE_LIMIT");parts.push(x.value);}
  return new TextDecoder("utf8",{fatal:true}).decode(Buffer.concat(parts));}finally{await reader.cancel().catch(()=>undefined);reader.releaseLock();}
}
/** A provisioned, isolated runner bridge is required. Never run model code in
 * the application process or give a runner production credentials. */
export async function executeHostedRunner(input:RunnerJob,cfg:Config,signal:AbortSignal,authorize:()=>Promise<boolean>){
  const req=job.parse(input);if(req.kind!=="runner"||req.repo!==cfg.repo||req.ceiling<1||req.ceiling>cfg.max||!req.files.every(x=>cfg.files.has(x)))throw Error("RUNNER_SCOPE");
  const requestHash=digest(JSON.stringify(req));
  const state:{completed?:z.infer<typeof response>}={};
  let used=false;
  const transport:RunnerTransport={
    createRun:async request=>{
      if(request.operation!==req.operation||request.repo!==req.repo||request.branch!==req.branch||request.baseSha!==req.baseSha||
        request.objective!==req.objective||JSON.stringify(request.files)!==JSON.stringify(req.files))throw Error("RUNNER_REQUEST_SCOPE");
      const raw=JSON.stringify(req),signature=createHmac("sha256",cfg.secret).update(raw).digest("hex");
      const res=await fetch(cfg.url,{method:"POST",redirect:"error",signal:request.signal,headers:{"content-type":"application/json","x-aion-signature":signature,"idempotency-key":req.operation},body:raw});
      if(!res.ok)throw Error("RUNNER_UNCONFIRMED");
      const body=await bounded(res),sig=res.headers.get("x-aion-signature")??"";
      const expected=createHmac("sha256",cfg.secret).update(body).digest("hex");
      if(!/^[a-f0-9]{64}$/.test(sig)||!timingSafeEqual(Buffer.from(sig,"hex"),Buffer.from(expected,"hex")))throw Error("RUNNER_SIGNATURE");
      const result=response.parse(JSON.parse(body));
      if(result.operation!==req.operation||result.requestHash!==requestHash)throw Error("RUNNER_RECEIPT_SCOPE");
      state.completed=result;return {pullRequest:result.pr};
    },
    inspectPullRequest:async(repo,pr)=>{if(!state.completed||state.completed.pr!==pr||state.completed.proof.repo!==repo)throw Error("RUNNER_PROOF_MISSING");return state.completed.proof;},
    reviewCommit:async({diff,sha})=>{if(!state.completed||state.completed.proof.diff!==diff||state.completed.proof.sha!==sha)throw Error("RUNNER_REVIEW_SCOPE");return state.completed.review;},
    cancelRun:async()=>{throw Error("RUNNER_CANCEL_UNCONFIRMED");}
  };
  const adapter=new TransportRunner({repository:cfg.repo,allowedFiles:[...cfg.files],isolated:true,temporaryCredentials:true,restrictedNetwork:true},{
    authorizeOnce:async binding=>{if(used||binding.paramsHash!==requestHash||binding.operation!==req.operation)return false;used=true;return authorize();},
    reconcile:async()=>{/* outer durable ledger settles the signed result */}
  },transport);
  const value=await prepareCodeReview(req,adapter,signal);
  if(!state.completed)throw Error("RUNNER_RECEIPT_MISSING");
  return {value,actualMicrousd:state.completed.actualMicrousd};
}


/** Read-only reconciliation. A lost start response never authorizes POST again.
 * The bridge must retain a signed terminal result for each operation. */
export async function recoverHostedRunner(input:RunnerJob,cfg:Config){
  const req=job.parse(input);
  if(req.kind!=="runner"||req.repo!==cfg.repo||req.ceiling<1||req.ceiling>cfg.max||!req.actions.includes("open-pr")||!req.files.every(f=>cfg.files.has(f)))throw Error("RUNNER_SCOPE");
  const url=new URL(cfg.url);url.pathname+="/"+req.operation;
  const signature=createHmac("sha256",cfg.secret).update("GET\n"+url.pathname).digest("hex");
  const res=await fetch(url,{method:"GET",redirect:"error",signal:AbortSignal.timeout(5000),headers:{"x-aion-signature":signature}});
  if(res.status===202||res.status===404)return null; // not proof that a job did not execute
  if(!res.ok)throw Error("RUNNER_STATUS_UNAVAILABLE");
  const body=await bounded(res),sig=res.headers.get("x-aion-signature")??"";
  const expected=createHmac("sha256",cfg.secret).update(body).digest("hex");
  if(!/^[a-f0-9]{64}$/.test(sig)||!timingSafeEqual(Buffer.from(sig,"hex"),Buffer.from(expected,"hex")))throw Error("RUNNER_SIGNATURE");
  const result=response.parse(JSON.parse(body)),p=result.proof;
  if(result.operation!==req.operation||result.requestHash!==digest(JSON.stringify(req))||p.repo!==req.repo||p.baseSha!==req.baseSha||p.branch!==req.branch||p.files.some(f=>!req.files.includes(f)))throw Error("RUNNER_RECEIPT_SCOPE");
  return {value:{pr:result.pr,sha:p.sha,checks:p.checks,review:result.review,diffHash:digest(p.diff)},actualMicrousd:result.actualMicrousd};
}
