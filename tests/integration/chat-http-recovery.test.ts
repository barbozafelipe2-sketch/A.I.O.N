import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {issueCsrfToken} from "../../src/server/auth/session.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {ChatExecutor} from "../../src/server/queue/chat-executor.js";
import {ChatOutbox} from "../../src/server/queue/outbox.js";
import {parseBrainStepResult,type BrainAdapter} from "../../src/server/models/brain-adapter.js";
import handler from "../../netlify/functions/chat.js";

const env=process.env.DATABASE_URL;
const enabled=process.env.AION_AUTH_DB_TEST==="1";
if(enabled&&env!=="postgres://postgres:ci-password@localhost:5432/aion_ci")throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>Pool};
const fixture=vi.hoisted(()=>({pool:null as unknown,owner:"",other:"",session:"http-fixture-session",secret:"synthetic-key-for-http-only",wakes:0,runtimeReady:true}));
vi.mock("../../src/server/http/handler.js",async original=>{
  const actual=await original<typeof import("../../src/server/http/handler.js")>();
  return {...actual,requireSession:async(req:Request)=>{
    const user=req.headers.get("x-fixture-auth");
    if(user!=="owner"&&user!=="other")
      return {response:actual.fail(401,"UNAUTHENTICATED","fixture auth missing",false,actual.newRequestId())};
    return {authed:{rt:{authPool:fixture.pool,config:{sessionSecret:fixture.secret,appEnv:"production",appOrigin:"https://fixture.invalid",modelBrainId:"gpt-6.1-terra"}},
      principal:{userId:user==="owner"?fixture.owner:fixture.other},session:{id:fixture.session}}};
  }};
});
vi.mock("../../src/server/queue/platform-executor.js",()=>({paidExecutionEnabled:()=>true,ownerChatPilotEnabled:()=>false,platformExecutorConfigIssue:()=>fixture.runtimeReady?null:"ASYNC_QUEUE"}));
vi.mock("../../src/server/queue/hosted-queue.js",()=>({publishHostedQueue:async()=>{fixture.wakes++;}}));

function input(user:string|null,method:string,path:string,body?:object,withCsrf=true){
  const headers=new Headers({origin:"https://fixture.invalid"});
  if(user)headers.set("x-fixture-auth",user);
  if(withCsrf)headers.set("x-csrf-token",issueCsrfToken(fixture.secret,fixture.session));
  if(body)headers.set("content-type","application/json");
  return new Request("https://fixture.invalid"+path,{method,headers,...(body?{body:JSON.stringify(body)}:{})});
}

describe.runIf(enabled)("Phase 02 HTTP admission through recovered durable receipt",()=>{
  let db:Pool;
  beforeAll(async()=>{
    vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_ENABLED","1");
    vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_KEY","e".repeat(64));
    vi.stubEnv("AION_HOSTED_CHAT_RECOVERY_ENABLED","1");
    fixture.owner=randomUUID();fixture.other=randomUUID();
    db=new Pg({connectionString:env!});fixture.pool=db;
    for(const id of [fixture.owner,fixture.other])
      await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'HTTP fixture','ACTIVE')",[id,id]);
    await new PostgresControls(db,{dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:10000}).setDispatch({userId:fixture.owner,enabled:true,requestId:randomUUID(),reason:"Synthetic test",enablePermitted:true});
  });
  afterAll(async()=>{vi.unstubAllEnvs();if(db)await db.end();});
  it.each([false,true])("deduplicates and settles a single receipt after reopening (stop requested: %s)",async stop=>{
    const pending:Promise<unknown>[]=[];
    const http=(req:Request)=>handler(req,{waitUntil:(p:Promise<unknown>)=>{pending.push(p);}} as Parameters<typeof handler>[1]);
    const path="/api/v1/chat/messages",body={clientMessageId:randomUUID(),text:"HTTP recovery fixture"};
    expect((await http(input(null,"POST",path,body))).status).toBe(401);
    expect((await http(input("owner","POST",path,body,false))).status).toBe(403);
    fixture.runtimeReady=false;
    try{
      const blocked=await http(input("owner","POST",path,body));
      expect(blocked.status).toBe(503);
      expect(await blocked.json()).toMatchObject({error:{code:"CHAT_RUNTIME_PENDING"}});
      expect(await (await http(input("owner","GET",path))).json()).toMatchObject({data:{admissionEnabled:false,admissionDiagnostic:"ASYNC_QUEUE"}});
    }finally{fixture.runtimeReady=true;}
    const resp=await Promise.all([http(input("owner","POST",path,body)),http(input("owner","POST",path,body))]);
    expect(resp.map(r=>r.status)).toEqual([202,202]);
    const values=await Promise.all(resp.map(r=>r.json() as Promise<{data:{taskId:string,messageId:string}}>));
    expect(values[0]!.data).toEqual(values[1]!.data);
    await Promise.all(pending);
    const {taskId,messageId}=values[0]!.data;
    expect((await db.query<{n:number}>("SELECT count(*)::int AS n FROM outbox WHERE aggregate_id=$1",[taskId])).rows[0]?.n).toBe(1);
    const statePath="/api/v1/tasks/"+taskId;
    expect((await http(input("other","GET",statePath))).status).toBe(404);
    const fake=new Map<string,string>();let intercept=true,calls=0;
    const journal=new BlobJournal({get:async k=>fake.get(k)??null,set:async(k,v)=>{
      if(intercept&&JSON.parse(v).kind==="RECEIPT")throw Error("fixture lost receipt");
      if(fake.has(k))return {modified:false};fake.set(k,v);return {modified:true};
    },list:async()=>({blobs:[...fake.keys()].map(key=>({key}))})});
    const cfg={environment:"test" as const,ownerId:fixture.owner,slotVersion:"http-fixture",outputBudget:100,timeoutMs:1000,
      price:{version:"http-fixture-price",inputPerMillionMicros:1000000,outputPerMillionMicros:2000000},homologated:true,
      limits:{dailyLimitMicrousd:1000,monthlyLimitMicrousd:1000,missionLimitMicrousd:1000}};
    const runner=(pool:AuthPool)=>new ChatExecutor(pool,journal,cfg,permit=>({
      getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
      estimateMaxCost:async()=>({currency:"USD",maximumMicros:100}),normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
      generateStep:async p=>{
        if(!await permit({operationId:p.operationId,maxCostMicrousd:100,pricingVersion:cfg.price.version}))throw Error("denied");
        calls++;
        return parseBrainStepResult(p.operationId,{operationId:p.operationId,status:"COMPLETE",
          proposals:[{kind:"RESPONSE",text:"Synthetic HTTP recovery response",complete:true}],
          contentSegments:[{text:"Synthetic HTTP recovery response"}],toolCalls:[],finishReason:"STOP",usage:{input:10,output:5},startedAt:new Date().toISOString()});
      }
    } satisfies BrainAdapter));
    const dispatch=await new ChatOutbox(db,"test").claim(fixture.owner);
    expect(dispatch?.wake.taskId).toBe(taskId);
    expect(await runner(db).consume(dispatch!.wake)).toBe("RECONCILING");
    if(stop){
      const stopped=await http(input("owner","POST","/api/v1/chat/messages/"+messageId+"/stop?taskId="+taskId));
      expect(stopped.status).toBe(200);
      expect(await stopped.json()).toMatchObject({data:{status:"RECONCILING",local:"REQUESTED",provider:"NOT_CONFIRMED"}});
    }
    const reopened=new Pg({connectionString:env!});
    try{
      fixture.pool=reopened;intercept=false;
      const service=runner(reopened);
      if(stop){
        expect(await service.recover(taskId)).toBe("CANCELLED");
      }else{
        expect((await Promise.all([service.recover(taskId),service.recover(taskId)])).sort()).toEqual(["ALREADY_COMMITTED","COMPLETED"]);
      }
      expect(await service.consume(dispatch!.wake)).toBe("STALE");
      const state=await (await http(input("owner","GET",statePath))).json() as {data:{status:string,resultRef:string}};
      expect(state.data.status).toBe(stop?"CANCELLED":"COMPLETED");
      if(stop){
        expect(state.data.resultRef).toBeNull();
        expect((await reopened.query("SELECT count(*)::int AS n FROM messages WHERE user_id=$1 AND reply_to_id=$2 AND role='ASSISTANT'",[fixture.owner,messageId])).rows)
          .toEqual([{n:0}]);
      }else{
        expect((await http(input("owner","GET","/api/v1/chat/messages/"+state.data.resultRef+"/content"))).status).toBe(200);
        expect((await http(input("other","GET","/api/v1/chat/messages/"+state.data.resultRef+"/content"))).status).toBe(404);
      }
      const {rows:[totals]}=await reopened.query<{n:number;cost:string}>(
        `SELECT COUNT(*)::int AS n,SUM(l.amount_microusd)::text AS cost FROM cost_ledger l
          JOIN operations o ON o.user_id=l.user_id AND o.id=l.operation_id WHERE l.user_id=$1 AND o.task_id=$2`,[fixture.owner,taskId]);
      expect(totals).toEqual({n:1,cost:"20"});
      expect(calls).toBe(1);
    }finally{fixture.pool=db;await reopened.end();}
  });
  it("stops the exact accepted task through the chat endpoint without publishing another wake",async()=>{
    const pending:Promise<unknown>[]=[];
    const http=(req:Request)=>handler(req,{waitUntil:(p:Promise<unknown>)=>{pending.push(p);}} as Parameters<typeof handler>[1]);
    const accepted=await http(input("owner","POST","/api/v1/chat/messages",{clientMessageId:randomUUID(),text:"Stop HTTP fixture"}));
    expect(accepted.status).toBe(202);
    const {data:{taskId,messageId}}=await accepted.json() as {data:{taskId:string;messageId:string}};
    await Promise.all(pending);
    const wakes=fixture.wakes;
    const path="/api/v1/chat/messages/"+messageId+"/stop?taskId="+taskId;
    expect((await http(input(null,"POST",path))).status).toBe(401);
    expect((await http(input("owner","POST",path,undefined,false))).status).toBe(403);
    const crossOrigin=input("owner","POST",path);crossOrigin.headers.set("origin","https://different.invalid");
    expect((await http(crossOrigin)).status).toBe(403);
    expect((await http(input("other","POST",path))).status).toBe(404);
    expect((await http(input("owner","POST",path+"&projectId="+randomUUID()))).status).toBe(404);
    fixture.runtimeReady=false;
    try{
      for(let n=0;n<2;n++){
        const response=await http(input("owner","POST",path));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({data:{status:"CANCELLED",local:"STOPPED"}});
      }
      const history=await (await http(input("owner","GET","/api/v1/chat/messages"))).json();
      expect(history).toMatchObject({data:{admissionEnabled:false,messages:expect.arrayContaining([
        expect.objectContaining({id:messageId,chatTaskId:taskId,taskStatus:"CANCELLED",chatStopRequested:true}),
      ])}});
    }finally{fixture.runtimeReady=true;}
    expect(fixture.wakes).toBe(wakes);
  });
  it("returns only public task reasons from history and task status",async()=>{
    const pending:Promise<unknown>[]=[];
    const http=(req:Request)=>handler(req,{waitUntil:(p:Promise<unknown>)=>{pending.push(p);}} as Parameters<typeof handler>[1]);
    const history="/api/v1/chat/messages";
    const accepted=await http(input("owner","POST",history,{clientMessageId:randomUUID(),text:"HTTP public reason fixture"}));
    expect(accepted.status).toBe(202);
    const {data:{taskId}}=await accepted.json() as {data:{taskId:string}};
    await Promise.all(pending);
    const taskPath="/api/v1/tasks/"+taskId;
    const setReason=(reason:string)=>db.query("UPDATE tasks SET reason_code=$3 WHERE user_id=$1 AND id=$2",[fixture.owner,taskId,reason]);
    await setReason("Private fixture diagnostic: never return this");
    for(const path of [history,taskPath]){
      const result=await http(input("owner","GET",path));
      expect(result.status).toBe(200);
      expect(await result.text()).not.toContain("Private fixture diagnostic");
    }
    await setReason("CONTEXT_CHUNK_NEXT");
    for(const path of [history,taskPath])
      expect(await (await http(input("owner","GET",path))).text()).toContain("CONTEXT_CHUNK_NEXT");
  });
  it("does not return excerpts from deferred private messages until the owner opens them",async()=>{
    const http=(req:Request)=>handler(req,{waitUntil:()=>{}} as unknown as Parameters<typeof handler>[1]);
    await db.query("INSERT INTO conversations(user_id,kind) VALUES($1,'MAIN') ON CONFLICT(user_id) WHERE kind='MAIN' DO NOTHING",[fixture.owner]);
    const {rows:[conversation]}=await db.query<{id:string}>("SELECT id FROM conversations WHERE user_id=$1 AND kind='MAIN'",[fixture.owner]);
    const id=randomUUID(),text="PRIVATE_DEFERRED_FIXTURE "+"x".repeat(4200);
    await db.query("INSERT INTO messages(id,user_id,conversation_id,role,status,seq,content_text) VALUES($1,$2,$3,'USER','RECEIVED',1000,$4)",[id,fixture.owner,conversation!.id,text]);
    const path="/api/v1/chat/messages";
    const latest=await http(input("owner","GET",path));
    const body=await latest.text();
    expect(latest.status).toBe(200);
    expect(body).not.toContain("PRIVATE_DEFERRED_FIXTURE");
    expect(JSON.parse(body)).toMatchObject({data:{messages:expect.arrayContaining([
      expect.objectContaining({id,preview:null,contentText:null,contentDeferred:true}),
    ])}});
    const open=path+"/"+id+"/content";
    expect((await http(input("other","GET",open))).status).toBe(404);
    expect(await (await http(input("owner","GET",open))).json()).toMatchObject({data:{text}});
  });
});
