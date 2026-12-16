import {randomUUID} from "node:crypto";
import {spawn} from "node:child_process";
import {appendFile,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {parseBrainStepResult} from "../../src/server/models/brain-adapter.js";
import {ChatExecutor} from "../../src/server/queue/chat-executor.js";
import {ChatOutbox,recoverExpiredChat} from "../../src/server/queue/outbox.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==uri)throw Error("DISPOSABLE_DB_REQUIRED");
const role=process.env.AION_PROCESS_FIXTURE_ROLE;
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};
const body="Reply from restart fixture";
const config=(ownerId:string)=>({environment:"test" as const,ownerId,slotVersion:"restart-fixture",outputBudget:100,timeoutMs:1000,
  price:{version:"restart-fixture",inputPerMillionMicros:1000000,outputPerMillionMicros:2000000},homologated:true,
  limits:{dailyLimitMicrousd:1000,monthlyLimitMicrousd:1000,missionLimitMicrousd:1000}});
const code=(e:unknown)=>(e as NodeJS.ErrnoException).code;
function killGroup(pid:number){
  try{process.kill(-pid,"SIGKILL");}catch(e){if(code(e)!=="ESRCH")throw e;}
}

describe.runIf(enabled&&role==="worker")("worker subprocess",()=>{
  it("leaves a committed checkpoint before receiving a kill signal",async()=>{
    const dir=process.env.AION_PROCESS_FIXTURE_DIR!;
    const {owner,wake}=JSON.parse(await readFile(join(dir,"input.json"),"utf8")) as {owner:string;wake:{taskId:string}};
    const db=new Pg({connectionString:uri});
    const journal=new BlobJournal({
      get:async k=>readFile(join(dir,k),"utf8").catch(e=>{if(code(e)==="ENOENT")return null;throw e;}),
      set:async(k,v)=>{
        if(JSON.parse(v).kind==="RECEIPT"){
          await writeFile(join(dir,"before-receipt"),"ready",{flag:"wx"});
          await new Promise<void>(()=>{setInterval(()=>undefined,2000).unref();});
        }
        try{await writeFile(join(dir,k),v,{flag:"wx"});return {modified:true};}
        catch(e){if(code(e)==="EEXIST")return {modified:false};throw e;}
      },
      list:async()=>({blobs:[]}),
    });
    try{
      const engine=new ChatExecutor(db,journal,config(owner),permit=>({
        getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
        estimateMaxCost:async()=>({currency:"USD",maximumMicros:100}),
        normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
        generateStep:async p=>{
          if(!await permit({operationId:p.operationId,maxCostMicrousd:100,pricingVersion:"restart-fixture"}))throw Error("DENIED");
          await appendFile(join(dir,"calls"),"call\n");
          return parseBrainStepResult(p.operationId,{operationId:p.operationId,status:"COMPLETE",proposals:[{kind:"RESPONSE",text:body,complete:true}],
            contentSegments:[{text:body}],toolCalls:[],finishReason:"STOP",usage:{input:10,output:5},startedAt:new Date().toISOString()});
        },
      }));
      await engine.consume(wake);
      throw Error("WORKER_SHOULD_HAVE_BEEN_KILLED");
    }finally{await db.end();}
  },20000);
});

describe.runIf(enabled&&!role&&process.platform==="linux")("Phase 02 process crash recovery",()=>{
  it("kills the worker after SQL staging and recovers one receipt, one response and one settlement",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"aion-restart-"));
    const db=new Pg({connectionString:uri}),owner=randomUUID();
    const children=new Set<number>();
    const childEntry=join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")),"vitest.mjs");
    try{
      await mkdir(join(dir,"v1"));
      await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Restart fixture','ACTIVE')",[owner,owner]);
      await new PostgresControls(db,{dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:10000}).setDispatch({userId:owner,enabled:true,requestId:randomUUID(),reason:"Synthetic test",enablePermitted:true});
      const accept=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
      const response=await accept(new Request("https://fixture.invalid/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({clientMessageId:randomUUID(),text:"Verify restart without another model call"})}));
      expect(response.status).toBe(202);
      const {taskId}=await response.json() as {taskId:string};
      const claim=await new ChatOutbox(db,"test").claim(owner);
      expect(claim?.wake.taskId).toBe(taskId);
      const wake=claim!.wake;
      await writeFile(join(dir,"input.json"),JSON.stringify({owner,wake}),{flag:"wx"});
      const child=spawn(process.execPath,[childEntry,"run","--no-file-parallelism",fileURLToPath(import.meta.url)],{
        detached:true,stdio:["ignore","pipe","pipe"],env:{PATH:process.env.PATH,DATABASE_URL:uri,AION_AUTH_DB_TEST:"1",
          AION_PROCESS_FIXTURE_ROLE:"worker",AION_PROCESS_FIXTURE_DIR:dir},
      });
      if(child.pid)children.add(child.pid);
      let exited=false,log="";
      child.stdout.on("data",data=>{log=(log+String(data)).slice(-3000);});
      child.stderr.on("data",data=>{log=(log+String(data)).slice(-3000);});
      const closed=new Promise<{signal:string|null}>((resolve,reject)=>{
        child.once("error",reject);child.once("exit",(_,signal)=>{exited=true;if(child.pid)children.delete(child.pid);resolve({signal});});
      });
      void closed.catch(()=>undefined);
      await expect.poll(async()=>{
        if(exited)throw Error("WORKER_EXITED: "+log);
        return readFile(join(dir,"before-receipt"),"utf8").catch(e=>{if(code(e)==="ENOENT")return "";throw e;});
      },{timeout:10000,interval:50}).toBe("ready");
      const before=await db.query<{status:string;n:number}>("SELECT t.status,(SELECT count(*)::int FROM checkpoints c WHERE c.user_id=t.user_id AND c.task_id=t.id) AS n FROM tasks t WHERE t.user_id=$1 AND t.id=$2",[owner,taskId]);
      expect(before.rows[0]).toEqual({status:"RUNNING",n:1});
      expect((await readdir(join(dir,"v1"))).length).toBe(1);
      killGroup(child.pid!);
      expect(await closed).toEqual({signal:"SIGKILL"});
      // Move only this synthetic lease into the past, rather than waiting thirty seconds in CI.
      await db.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE user_id=$1 AND id=$2",[owner,taskId]);
      expect(await recoverExpiredChat(db,owner,taskId)).toBe("RECONCILING");
      const restarted=new Pg({connectionString:uri});
      const journal=new BlobJournal({
        get:async k=>readFile(join(dir,k),"utf8").catch(e=>{if(code(e)==="ENOENT")return null;throw e;}),
        set:async(k,v)=>{
          try{await writeFile(join(dir,k),v,{flag:"wx"});return {modified:true};}
          catch(e){if(code(e)==="EEXIST")return {modified:false};throw e;}
        },list:async()=>({blobs:(await readdir(join(dir,"v1"))).map(k=>({key:"v1/"+k}))}),
      });
      try{
        const engine=new ChatExecutor(restarted,journal,config(owner),()=>{throw Error("RECOVERY_MUST_NOT_INVOKE_MODEL");});
        expect(await engine.recover(taskId)).toBe("COMPLETED");
        expect(await engine.recover(taskId)).toBe("ALREADY_COMMITTED");
        expect(await engine.consume(wake)).toBe("STALE");
        expect(await readFile(join(dir,"calls"),"utf8")).toBe("call\n");
        const receipts=await journal.listSince(0);
        expect(receipts.map(e=>e.kind).sort()).toEqual(["INTENT","RECEIPT"]);
        const final=await restarted.query<{status:string;replies:number;charges:number;amount:string}>(
          "SELECT t.status,(SELECT count(*)::int FROM messages m WHERE m.user_id=t.user_id AND m.reply_to_id=t.source_message_id) AS replies,(SELECT count(*)::int FROM cost_ledger l WHERE l.user_id=t.user_id) AS charges,(SELECT sum(amount_microusd)::text FROM cost_ledger l WHERE l.user_id=t.user_id) AS amount FROM tasks t WHERE t.user_id=$1 AND t.id=$2",[owner,taskId]);
        expect(final.rows[0]).toEqual({status:"COMPLETED",replies:1,charges:1,amount:"20"});
      }finally{await restarted.end();}
    }finally{
      for(const pid of children)killGroup(pid);
      await db.end();await rm(dir,{recursive:true,force:true});
    }
  },20000);
});
