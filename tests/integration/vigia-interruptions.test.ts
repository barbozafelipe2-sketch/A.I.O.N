import {randomUUID} from "node:crypto";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import {spawn} from "node:child_process";
import {appendFile,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {parseBrainStepResult} from "../../src/server/models/brain-adapter.js";
import {ChatExecutor} from "../../src/server/queue/chat-executor.js";
import {ChatOutbox,recoverExpiredChat} from "../../src/server/queue/outbox.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==uri)throw Error("DISPOSABLE_DB_REQUIRED");
const role=process.env.AION_CRASH_CASE;
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string;options?:string})=>Pool};
const body="Reply from restart fixture";
const config=(ownerId:string)=>({environment:"test" as const,ownerId,slotVersion:"restart-fixture",outputBudget:100,timeoutMs:1000,
  price:{version:"restart-fixture",inputPerMillionMicros:1000000,outputPerMillionMicros:2000000},homologated:true,
  limits:{dailyLimitMicrousd:1000,monthlyLimitMicrousd:1000,missionLimitMicrousd:1000}});
const code=(e:unknown)=>(e as NodeJS.ErrnoException).code;
function killGroup(pid:number){
  try{process.kill(-pid,"SIGKILL");}catch(e){if(code(e)!=="ESRCH")throw e;}
}
import {resumePreEffect} from "../../src/server/queue/pre-effect-recovery.js";

const cases=["CR01","CR02","CR03","CR04","CR05","CR06","CR07","CR08","CR09","CR10"];
const file=async(path:string)=>readFile(path,"utf8").catch(e=>{if(code(e)==="ENOENT")return "";throw e;});
async function stop(dir:string,point:string){
  if(role!==point)return;
  await writeFile(join(dir,"barrier"),point,{flag:"wx"});
  await new Promise<void>(()=>{});
}
function admission(db:AuthPool,owner:string,message:string){
  return makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})})(
    new Request("https://fixture.invalid/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({clientMessageId:message,text:"Synthetic restart check"})}));
}
function engine(db:AuthPool,owner:string,dir:string){
  const journal=new BlobJournal({
    get:async k=>(await file(join(dir,k)))||null,
    set:async(k,v)=>{
      await stop(dir,JSON.parse(v).kind==="INTENT"?"CR05":"CR09");
      try{await writeFile(join(dir,k),v,{flag:"wx"});return {modified:true};}
      catch(e){if(code(e)==="EEXIST")return {modified:false};throw e;}
    },
    list:async()=>({blobs:(await readdir(join(dir,"v1"))).map(k=>({key:"v1/"+k}))})
  });
  return new ChatExecutor(db,journal,config(owner),permit=>({
    getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
    estimateMaxCost:async()=>{await stop(dir,"CR04");return {currency:"USD",maximumMicros:100};},
    normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
    generateStep:async input=>{
      await stop(dir,"CR06");
      if(!await permit({operationId:input.operationId,maxCostMicrousd:100,pricingVersion:"restart-fixture"}))throw Error("DENIED");
      await appendFile(join(dir,"calls"),"call\n");
      await stop(dir,"CR07");
      const result=parseBrainStepResult(input.operationId,{operationId:input.operationId,status:"COMPLETE",
        proposals:[{kind:"RESPONSE",text:body,complete:true}],contentSegments:[{text:body}],toolCalls:[],
        finishReason:"STOP",usage:{input:10,output:5},startedAt:new Date().toISOString()});
      await writeFile(join(dir,"provider-response"),result.operationId,{flag:"wx"});
      return result;
    }
  }));
}
// CR07/08 intentionally retain an uncertain global lock. Give each test its
// own lock table so the next case cannot consume or clear another case's lock.
function namespace(owner:string){
  if(!/^[a-f0-9-]{36}$/.test(owner))throw Error("INVALID_FIXTURE");
  return "crash_"+owner.replaceAll("-","");
}
function isolatedPool(owner:string){
  return new Pg({connectionString:uri,options:"-c search_path="+namespace(owner)+",public"});
}
describe.runIf(enabled&&!!role)("isolated worker",()=>{
  it("halts at the requested boundary",async()=>{
    const dir=process.env.AION_CRASH_DIR!;
    const {owner,message}=JSON.parse(await file(join(dir,"input")));
    const db=isolatedPool(owner);
    const wrapped:AuthPool={query:db.query.bind(db),connect:async()=>{
      const c=await db.connect();
      return {release:()=>c.release(),query:async<T>(sql:string,params?:unknown[])=>{
        if(sql==="COMMIT")await stop(dir,"CR01");
        if(sql.startsWith("INSERT INTO checkpoints"))await stop(dir,"CR08");
        return c.query<T>(sql,params);
      }};
    }};
    try{
      expect((await admission(wrapped,owner,message)).status).toBe(202);
      await stop(dir,"CR02");
      await new ChatOutbox(wrapped,"test").publishOne(owner,async wake=>{
        await writeFile(join(dir,"transport"),JSON.stringify(wake),{flag:"wx"});
        await stop(dir,"CR03");
        expect(await engine(wrapped,owner,dir).consume(wake)).toBe("COMPLETED");
        await stop(dir,"CR10");
        return {accepted:true};
      });
      throw Error("BARRIER_MISSED");
    }finally{await db.end();}
  },30000);
});
async function interrupt(dir:string,point:string){
  const cli=join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")),"vitest.mjs");
  const child=spawn(process.execPath,[cli,"run","--no-file-parallelism",fileURLToPath(import.meta.url)],{
    detached:true,stdio:["ignore","pipe","pipe"],env:{PATH:process.env.PATH,DATABASE_URL:uri,AION_AUTH_DB_TEST:"1",
      AION_CRASH_CASE:point,AION_CRASH_DIR:dir}});
  let log="",exited=false;
  for(const stream of [child.stdout,child.stderr])stream.on("data",v=>{log=(log+String(v)).slice(-5000);});
  const closed=new Promise<string|null>((resolve,reject)=>{
    child.once("error",reject);child.once("exit",(_,signal)=>{exited=true;resolve(signal);});
  });
  try{
    const deadline=Date.now()+15000; while(Date.now()<deadline){
      if(exited)throw Error("EARLY_EXIT "+log);
      if((await file(join(dir,"barrier")))===point)break;await new Promise(resolve=>setTimeout(resolve,40));
    } expect(await file(join(dir,"barrier"))).toBe(point);
  }finally{if(child.pid&&!exited)killGroup(child.pid);}
  expect(await closed).toBe("SIGKILL");
}

describe.runIf(enabled&&!role&&process.platform==="linux")("F04 local crash matrix",()=>{
  it.each(cases)("%s fences duplicate work after a process kill",async point=>{
    const dir=await mkdtemp(join(tmpdir(),"aion-crash-")),owner=randomUUID(),message=randomUUID();
    const admin=new Pg({connectionString:uri});
    const schema=namespace(owner),db=isolatedPool(owner);
    await admin.query("CREATE SCHEMA "+schema);
    await admin.query("CREATE TABLE "+schema+".execution_locks (LIKE public.execution_locks INCLUDING ALL)");
    try{
      await mkdir(join(dir,"v1"));
      await writeFile(join(dir,"input"),JSON.stringify({owner,message}));
      await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Fixture','ACTIVE')",[owner,owner]);
      await new PostgresControls(db,config(owner).limits).setDispatch({userId:owner,enabled:true,requestId:randomUUID(),reason:"Synthetic crash matrix",enablePermitted:true});
      await interrupt(dir,point);
      if(point==="CR01")expect((await db.query("SELECT id FROM tasks WHERE user_id=$1",[owner])).rows).toHaveLength(0);
      const accepted=await admission(db,owner,message);
      const {taskId}=await accepted.json() as {taskId:string};
      expect((await db.query("SELECT id FROM tasks WHERE user_id=$1",[owner])).rows).toEqual([{id:taskId}]);
      const transport=await file(join(dir,"transport"));
      const outbox=new ChatOutbox(db,"test"),worker=engine(db,owner,dir);
      // Advance only the killed fixture's locks, without changing application time.
      await db.query("UPDATE outbox SET claimed_until=now()-interval '1 second' WHERE user_id=$1",[owner]);
      await db.query("UPDATE tasks SET lease_until=now()-interval '1 second' WHERE id=$1 AND status='RUNNING'",[taskId]);
      const resume=await resumePreEffect(db,owner,taskId,config(owner).limits);
      expect(resume).toBe(point==="CR04");
      if(point<="CR04"){
        const delivery=await outbox.claim(owner);
        expect(delivery?.wake.taskId).toBe(taskId);
        if(point==="CR03")expect(delivery?.wake).toEqual(JSON.parse(transport));
        expect(await worker.consume(delivery!.wake)).toBe("COMPLETED");
        expect(await outbox.acknowledge(delivery!)).toBe(true);
      }else if(point!=="CR10"){
        expect(await recoverExpiredChat(db,owner,taskId)).toBe(point<="CR06"?"BLOCKED":"RECONCILING");
        if(point>="CR07")expect(await worker.recover(taskId)).toBe(point==="CR09"?"COMPLETED":"RECONCILING");
      }
      if(transport)expect(await worker.consume(JSON.parse(transport))).toBe("STALE");
      const blocked=point==="CR05"||point==="CR06",uncertain=point==="CR07"||point==="CR08";
      const done=!blocked&&!uncertain;
      expect(await file(join(dir,"calls"))).toBe(blocked?"":"call\n");
      const {rows}=await db.query(`SELECT t.status,
        (SELECT count(*)::int FROM messages m WHERE m.user_id=t.user_id AND m.reply_to_id=t.source_message_id) replies,
        (SELECT count(*)::int FROM cost_ledger l WHERE l.user_id=t.user_id) charges,
        (SELECT count(*)::int FROM budget_reservations r WHERE r.user_id=t.user_id AND r.status='HELD') holds
        FROM tasks t WHERE t.id=$1`,[taskId]);
      expect(rows).toEqual([{status:done?"COMPLETED":blocked?"BLOCKED":"RECONCILING",
        replies:done?1:0,charges:done?1:0,holds:uncertain?1:0}]);
      const {rows:[budget]}=await db.query<{reserved:string;spent:string}>(`
        SELECT coalesce(sum(reserved_microusd),0)::text AS reserved,coalesce(sum(spent_microusd),0)::text AS spent
        FROM budget_buckets WHERE user_id=$1 AND scope='DAILY'`,[owner]);
      expect(budget).toEqual({reserved:uncertain?"100":"0",spent:done?"20":"0"});
      expect(Boolean(await file(join(dir,"provider-response")))).toBe(done||point==="CR08");
      const locks=await db.query("SELECT owner FROM execution_locks WHERE owner IS NOT NULL");
      expect(locks.rows).toHaveLength(uncertain?1:0);
    }finally{
      await db.end();
      try{await admin.query("DROP TABLE "+schema+".execution_locks");await admin.query("DROP SCHEMA "+schema);}
      finally{await admin.end();await rm(dir,{recursive:true,force:true});}
    }
  },30000);
});
