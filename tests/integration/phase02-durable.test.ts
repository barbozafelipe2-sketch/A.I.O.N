import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {beforeAll,afterAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {makeChatHistory} from "../../src/server/chat/history.js";
import {readConversationEvents} from "../../src/server/chat/events.js";
import {createInternalMission,claimInternalMission,finishInternalStep,readInternalMission,controlInternalMission} from "../../src/server/queue/internal-mission.js";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import {readPostgresBudget} from "../../src/server/budget/postgres-snapshot.js";
import {ChatOutbox,recoverExpiredChat} from "../../src/server/queue/outbox.js";

import {createMissionProofStatusHttp} from "../../netlify/functions/mission-proof-status.js";
import {fail,type AuthedRequest} from "../../src/server/http/handler.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const url=process.env.DATABASE_URL;
const ciUrl="postgres://postgres:ci-password@localhost:5432/aion_ci";
const smokeUrl=/^postgres:\/\/postgres:[a-f0-9]{48}@127\.0\.0\.1:\d{4,5}\/aion_mission_smoke$/;
if(enabled&&url!==ciUrl&&(!url||!smokeUrl.test(url)))throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>Pool};
const owner=randomUUID(),other=randomUUID();
let db:Pool,sourceId:string,conversationId:string,chatTaskId:string;
describe.runIf(enabled)("Phase 02 durable private slice",()=>{
  beforeAll(async()=>{
    db=new Pg({connectionString:url!});
    for(const id of [owner,other]){
      await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Fixture','ACTIVE')",[id,id]);
      await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES($1,false,'fixture')",[id]);
    }
  });
  afterAll(async()=>{if(db)await db.end();}); // CI database is discarded in full.
  it("admits once, returns 202 and isolates history and events",async()=>{
    const send=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
    const clientMessageId=randomUUID();
    const req=(text:string)=>new Request("https://aion.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clientMessageId,text})});
    const a=await send(req("one two three"));
    expect(a.status).toBe(202);
    const body=await a.json() as {messageId:string;taskId:string};
    sourceId=body.messageId;chatTaskId=body.taskId;
    expect(await (await send(req("one two three"))).json()).toEqual(body);
    expect((await send(req("changed"))).status).toBe(409);
    const read=(id:string)=>makeChatHistory({db,cursorKey:Buffer.alloc(32,7),authenticate:async()=>({userId:id})})(new Request("https://aion.test/api/v1/chat/messages"));
    const mine=await (await read(owner)).json() as {conversationId:string;messages:unknown[]};
    conversationId=mine.conversationId;expect(mine.messages).toHaveLength(1);
    const theirs=await (await read(other)).json() as {messages:unknown[]};
    expect(theirs.messages).toHaveLength(0);
    expect((await readConversationEvents(db,{userId:other,conversationId,after:0,limit:20})).kind).toBe("NOT_FOUND");
    expect((await readConversationEvents(db,{userId:owner,conversationId,after:0,limit:20})).kind).toBe("PAGE");
  });
  it("replays the same wake after lost acknowledgement and recovers a safe expired chat lease",async()=>{
    const a=new ChatOutbox(db,"test"),b=new ChatOutbox(db,"test");
    const first=await a.claim(owner);expect(first?.wake.taskId).toBe(chatTaskId);
    expect(await b.claim(owner)).toBeNull();
    await db.query("UPDATE outbox SET claimed_until=clock_timestamp()-interval '1 second' WHERE id=$1",[first!.id]);
    const second=await b.claim(owner);
    expect(second?.wake).toEqual(first?.wake);
    expect(await a.acknowledge(first!)).toBe(false);
    expect(await b.acknowledge(second!)).toBe(true);
    expect(await a.claim(owner)).toBeNull();
    await db.query("UPDATE tasks SET status='RUNNING',lease_owner='aion-chat-dead-worker',lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[chatTaskId]);
    const recover=await Promise.all([recoverExpiredChat(db,owner,chatTaskId),recoverExpiredChat(db,owner,chatTaskId)]);
    expect(recover.sort()).toEqual(["QUEUED","STALE"]);
    const wake=await a.claim(owner);expect(wake?.wake.taskId).toBe(chatTaskId);
    expect(wake?.wake.expectedVersion).toBeGreaterThan(first!.wake.expectedVersion);
    expect(await a.acknowledge(wake!)).toBe(true);
    const {rows:[n]}=await db.query<{n:number}>("SELECT count(*)::int AS n FROM outbox WHERE aggregate_id=$1 AND event_type='CHAT_WAKE'",[chatTaskId]);
    expect(n?.n).toBe(1);
  });
  it("recovers interrupted mission lease, rejects stale worker and commits one result",async()=>{
    await expect(createInternalMission(db,other,sourceId)).rejects.toThrow("SOURCE_NOT_FOUND");
    const task=await createInternalMission(db,owner,sourceId);
    const first=await claimInternalMission(db,owner,task,"fixture-old");expect(first?.key).toBe("READ");
    expect(await claimInternalMission(db,owner,task,"fixture-competing")).toBeNull();
    await db.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[task]);
    const restarted=new Pg({connectionString:url!});
    try{
      const recovered=await claimInternalMission(restarted,owner,task,"fixture-new");
      expect(recovered?.key).toBe("READ");
      expect((await finishInternalStep(db,first!)).kind).toBe("STALE");
      expect((await finishInternalStep(restarted,recovered!)).kind).toBe("QUEUED");
      for(const key of ["TRANSFORM","VERIFY"]){
        const next=await claimInternalMission(restarted,owner,task,"fixture-new");expect(next?.key).toBe(key);
        expect((await finishInternalStep(restarted,next!)).kind).toBe(key==="VERIFY"?"COMPLETED":"QUEUED");
        expect((await finishInternalStep(restarted,next!)).kind).toBe("STALE");
      }
      expect(await claimInternalMission(db,owner,task,"fixture-new")).toBeNull();
      const {rows:[r]}=await db.query<{status:string;n:number;result_ref:string}>("SELECT t.status,t.result_ref,(SELECT count(*)::int FROM checkpoints WHERE task_id=t.id) AS n FROM tasks t WHERE t.id=$1",[task]);
      expect(r?.status).toBe("COMPLETED");expect(r?.n).toBe(3);expect(r?.result_ref).toBeTruthy();
      const {rows:[c]}=await db.query<{manifest_ref:string}>("SELECT manifest_ref FROM checkpoints WHERE id=$1",[r?.result_ref]);
      expect(JSON.parse(c!.manifest_ref)).toMatchObject({words:3,verified:true});
      expect(await readInternalMission(db,other,task)).toBeNull();
      expect(await readInternalMission(db,owner,task)).toMatchObject({status:"COMPLETED",completed:["READ","TRANSFORM","VERIFY"],verified:true});
      const {rows:[intermediate]}=await db.query<{checkpoint_ref:string}>("SELECT checkpoint_ref FROM steps WHERE user_id=$1 AND task_id=$2 AND step_key='READ'",[owner,task]);
      await db.query("UPDATE tasks SET result_ref=$3 WHERE user_id=$1 AND id=$2",[owner,task,intermediate!.checkpoint_ref]);
      expect(await readInternalMission(db,owner,task)).toMatchObject({status:"COMPLETED",verified:false,guidance:"REVIEW_PROOF"});
      await db.query("UPDATE tasks SET result_ref=$3 WHERE user_id=$1 AND id=$2",[owner,task,r!.result_ref]);
      await db.query("UPDATE checkpoints SET manifest_ref=$3 WHERE user_id=$1 AND id=$2",[owner,r!.result_ref,JSON.stringify({words:3,verified:true})]);
      expect(await readInternalMission(db,owner,task)).toMatchObject({status:"COMPLETED",completed:["READ","TRANSFORM"],verified:false});
    }finally{await restarted.end();}
  });
  it("controls only the owned private fixture and preserves committed checkpoints",async()=>{
    const taskId=await createInternalMission(db,owner,sourceId);
    const start=await readInternalMission(db,owner,taskId);
    expect(start).toMatchObject({status:"QUEUED",completed:[],verified:false});
    const apply=(action:"PAUSE"|"RESUME"|"CANCEL",expectedVersion:number,ownerId=owner)=>
      controlInternalMission(db,{taskId,ownerId,action,expectedVersion});
    expect(await readInternalMission(db,other,taskId)).toBeNull();
    expect(await apply("CANCEL",start!.version,other)).toEqual({kind:"NOT_FOUND"});
    expect(await readInternalMission(db,owner,chatTaskId)).toBeNull();
    const read=await claimInternalMission(db,owner,taskId,"fixture-reader");
    await finishInternalStep(db,read!);
    const transform=await claimInternalMission(db,owner,taskId,"fixture-transformer");
    expect(transform?.key).toBe("TRANSFORM");
    const running=await readInternalMission(db,owner,taskId);
    const competing=await Promise.all([apply("PAUSE",running!.version),apply("PAUSE",running!.version)]);
    expect(competing.map(v=>v.kind).sort()).toEqual(["STALE","UPDATED"]);
    expect((await finishInternalStep(db,transform!)).kind).toBe("STALE");
    expect(await claimInternalMission(db,owner,taskId,"fixture-paused")).toBeNull();
    const paused=await readInternalMission(db,owner,taskId);
    expect(paused).toMatchObject({status:"PAUSED",completed:["READ"],verified:false});
    expect((await apply("RESUME",paused!.version)).kind).toBe("UPDATED");
    const next=await claimInternalMission(db,owner,taskId,"fixture-resumed");
    expect(next?.key).toBe("TRANSFORM");
    expect((await finishInternalStep(db,next!)).kind).toBe("QUEUED");
    const beforeCancel=await readInternalMission(db,owner,taskId);
    expect((await apply("CANCEL",beforeCancel!.version)).kind).toBe("UPDATED");
    const cancelled=await readInternalMission(db,owner,taskId);
    expect(cancelled).toMatchObject({status:"CANCELLED",completed:["READ","TRANSFORM"],verified:false});
    expect((await apply("RESUME",cancelled!.version)).kind).toBe("INVALID_STATE");
    expect(await claimInternalMission(db,owner,taskId,"fixture-cancelled")).toBeNull();
    const {rows}=await db.query<{status:string}>("SELECT status FROM steps WHERE task_id=$1 AND step_key='VERIFY'",[taskId]);
    expect(rows).toEqual([{status:"CANCELLED"}]);
  });
  it("pins the accepted source and blocks durably after a later source change",async()=>{
    const source=randomUUID();
    await db.query("INSERT INTO messages(id,user_id,conversation_id,role,status,seq,content_text) VALUES($1,$2,$3,'USER','RECEIVED',999,'Original fixture text')",[source,owner,conversationId]);
    const first=await createInternalMission(db,owner,source),second=await createInternalMission(db,owner,source);
    const read=await claimInternalMission(db,owner,second,"fixture-initial-read");
    expect((await finishInternalStep(db,read!)).kind).toBe("QUEUED");
    const transform=await claimInternalMission(db,owner,second,"fixture-initial-transform");
    const pending=await claimInternalMission(db,owner,first,"fixture-pending-read");
    await db.query("UPDATE messages SET content_text='Changed fixture text',version=version+1 WHERE user_id=$1 AND id=$2",[owner,source]);
    expect(await finishInternalStep(db,pending!)).toEqual({kind:"BLOCKED"});
    expect(await finishInternalStep(db,transform!)).toEqual({kind:"BLOCKED"});
    expect(await finishInternalStep(db,transform!)).toEqual({kind:"STALE"});
    expect(await readInternalMission(db,owner,first)).toMatchObject({status:"BLOCKED",completed:[],verified:false});
    expect(await readInternalMission(db,owner,second)).toMatchObject({status:"BLOCKED",completed:["READ"],verified:false,guidance:"READMIT_FROM_CURRENT_SOURCE"});
    expect(await claimInternalMission(db,owner,second,"fixture-retry")).toBeNull();
  });
  it("does not claim old-plan steps or commit an old-plan lease",async()=>{
    const task=await createInternalMission(db,owner,sourceId);
    await db.query("UPDATE tasks SET active_plan_version=2 WHERE user_id=$1 AND id=$2",[owner,task]);
    expect(await claimInternalMission(db,owner,task,"fixture-wrong-plan")).toBeNull();
    await db.query("UPDATE tasks SET active_plan_version=1 WHERE user_id=$1 AND id=$2",[owner,task]);
    const lease=await claimInternalMission(db,owner,task,"fixture-current-plan");
    expect(lease?.key).toBe("READ");
    await db.query("UPDATE tasks SET active_plan_version=2 WHERE user_id=$1 AND id=$2",[owner,task]);
    expect(await finishInternalStep(db,lease!)).toEqual({kind:"STALE"});
    const stored=await db.query("SELECT id FROM checkpoints WHERE user_id=$1 AND task_id=$2",[owner,task]);
    expect(stored.rows).toEqual([]);
  });
  it("parks invalid checkpoint chains instead of retrying the same mission",async()=>{
    const task=await createInternalMission(db,owner,sourceId);
    const read=await claimInternalMission(db,owner,task,"fixture-predecessor");
    const first=await finishInternalStep(db,read!);
    if(first.kind!=="QUEUED")throw Error("EXPECTED_CHECKPOINT");
    const next=await claimInternalMission(db,owner,task,"fixture-next-step");
    await db.query("UPDATE checkpoints SET manifest_ref='unreadable fixture' WHERE user_id=$1 AND id=$2",[owner,first.checkpointId]);
    expect(await finishInternalStep(db,next!)).toEqual({kind:"BLOCKED"});
    expect(await finishInternalStep(db,next!)).toEqual({kind:"STALE"});
    expect(await claimInternalMission(db,owner,task,"fixture-retry")).toBeNull();
    const {rows}=await db.query("SELECT status,reason_code,lease_owner,result_ref FROM tasks WHERE user_id=$1 AND id=$2",[owner,task]);
    expect(rows).toEqual([{status:"BLOCKED",reason_code:"MISSION_CHECKPOINT_INVALID",lease_owner:null,result_ref:null}]);
    const evidence=await db.query("SELECT id FROM checkpoints WHERE user_id=$1 AND task_id=$2",[owner,task]);
    expect(evidence.rows).toEqual([{id:first.checkpointId}]);
  });
  it("exposes scoped mission progress without returning a result pointer or source digest",async()=>{
    const mission=await createInternalMission(db,owner,sourceId);
    const origin="https://aion.test";
    const request=(taskId:string,user:string|null=owner,method="GET",query="")=>new Request(origin+"/api/v1/missions/"+taskId+"/proof-status"+query,
      {method,headers:user?{"x-fixture-owner":user}:{}});
    const authenticate=async(req:Request,requestId:string)=>{
      const userId=req.headers.get("x-fixture-owner");
      return userId?{authed:{rt:{authPool:db},principal:{userId}} as unknown as AuthedRequest}:
        {response:fail(401,"UNAUTHENTICATED","session missing",false,requestId)};
    };
    const api=createMissionProofStatusHttp({enabled:()=>true,authenticate});
    expect((await createMissionProofStatusHttp({enabled:()=>false,authenticate})(request(mission))).status).toBe(404);
    expect((await api(request(mission,null))).status).toBe(401);
    expect((await api(request(mission,other))).status).toBe(404);
    expect((await api(request(chatTaskId))).status).toBe(404);
    expect((await api(request(mission,owner,"POST"))).status).toBe(405);
    expect((await api(request(mission,owner,"GET","?userId="+other))).status).toBe(400);
    const recent=(user:string|null)=>new Request(origin+"/api/v1/missions/proof-status",{headers:user?{"x-fixture-owner":user}:{}});
    expect((await createMissionProofStatusHttp({enabled:()=>false,authenticate})(recent(owner))).status).toBe(404);
    expect((await api(recent(null))).status).toBe(401);
    expect(await (await api(recent(other))).json()).toMatchObject({data:{items:[]}});
    const list=await (await api(recent(owner))).json() as {data:{items:{id:string;createdAt:string}[]}};
    expect(list.data.items.map(x=>x.id)).toContain(mission);
    expect(list.data.items.map(x=>x.id)).not.toContain(chatTaskId);
    expect(list.data.items.length).toBeLessThanOrEqual(12);
    expect(list.data.items.every(x=>Object.keys(x).sort().join(",")==="createdAt,id")).toBe(true);
    const lease=await claimInternalMission(db,owner,mission,"fixture-http-status");
    await finishInternalStep(db,lease!);
    const response=await api(request(mission));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const {data}=await response.json() as {data:object};
    expect(Object.keys(data).sort()).toEqual(["completed","guidance","status","timeline","verified","version"]);
    expect(data).toMatchObject({status:"QUEUED",completed:["READ"],timeline:[{step:"READ",committedAt:expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)}],verified:false,guidance:null});
    await db.query("UPDATE tasks SET status='BLOCKED',reason_code='PRIVATE FIXTURE DETAIL' WHERE user_id=$1 AND id=$2",[owner,mission]);
    const blocked=await api(request(mission));
    const body=await blocked.text();
    expect(body).not.toContain("PRIVATE FIXTURE DETAIL");
    expect(JSON.parse(body)).toMatchObject({data:{status:"BLOCKED",guidance:"REVIEW_PROOF"}});
    await db.query("UPDATE tasks SET reason_code='MISSION_SOURCE_CHANGED' WHERE user_id=$1 AND id=$2",[owner,mission]);
    expect(await (await api(request(mission))).json()).toMatchObject({data:{guidance:"READMIT_FROM_CURRENT_SOURCE"}});
  });
  it("admits one proof for a caller request across independent connections",async()=>{
    const requestId=randomUUID();
    const restarted=new Pg({connectionString:url!});
    try{
      const input2=randomUUID();
      await db.query("INSERT INTO messages(id,user_id,conversation_id,role,status,seq,content_text) VALUES($1,$2,$3,'USER','RECEIVED',1000,'Second synthetic source')",[input2,owner,conversationId]);
      const [first,retry]=await Promise.all([createInternalMission(db,owner,sourceId,requestId),createInternalMission(restarted,owner,sourceId,requestId)]);
      expect(first).toBe(retry);
      expect(await createInternalMission(db,owner,sourceId,requestId)).toBe(first);
      await expect(createInternalMission(db,owner,input2,requestId)).rejects.toThrow("MISSION_REQUEST_CONFLICT");
      await expect(createInternalMission(db,other,sourceId,requestId)).rejects.toThrow("SOURCE_NOT_FOUND");
      const audit=await db.query("SELECT resource_id FROM audit_events WHERE user_id=$1 AND resource_id=$2 AND event_type='INTERNAL_MISSION_CREATED'",[owner,first]);
      expect(audit.rows).toEqual([{resource_id:first}]);
    }finally{await restarted.end();}
  });
  it("denies new work when the owner is disabled and does not commit an existing lease",async()=>{
    const account=randomUUID(),conversation=randomUUID(),message=randomUUID();
    await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Inactive fixture','ACTIVE')",[account,account]);
    await db.query("INSERT INTO conversations(id,user_id,kind) VALUES($1,$2,'MAIN')",[conversation,account]);
    await db.query("INSERT INTO messages(id,user_id,conversation_id,role,status,seq,content_text) VALUES($1,$2,$3,'USER','RECEIVED',1,'Synthetic private input')",[message,account,conversation]);
    const task=await createInternalMission(db,account,message);
    const pending=await createInternalMission(db,account,message);
    const lease=await claimInternalMission(db,account,task,"fixture-disabled-owner");
    await db.query("UPDATE users SET status='DISABLED' WHERE id=$1",[account]);
    await expect(createInternalMission(db,account,message)).rejects.toThrow("MISSION_OWNER_INACTIVE");
    expect(await claimInternalMission(db,account,pending,"fixture-retry-disabled")).toBeNull();
    expect(await readInternalMission(db,account,task)).toBeNull();
    expect(await controlInternalMission(db,{ownerId:account,taskId:task,expectedVersion:2,action:"CANCEL"})).toEqual({kind:"NOT_FOUND"});
    expect(await finishInternalStep(db,lease!)).toEqual({kind:"BLOCKED"});
    const proof=await db.query("SELECT id FROM checkpoints WHERE user_id=$1 AND task_id=$2",[account,task]);
    expect(proof.rows).toEqual([]);
    await db.query("UPDATE users SET status='ACTIVE' WHERE id=$1",[account]);
    expect(await readInternalMission(db,account,task)).toMatchObject({status:"BLOCKED",verified:false});
  });
  it("reserves once across workers and releases only undispatched attempts",async()=>{
    const task=await createInternalMission(db,owner,sourceId);
    const {rows:[step]}=await db.query<{id:string}>("SELECT id FROM steps WHERE task_id=$1 AND step_key='READ'",[task]);
    const {rows:[op]}=await db.query<{id:string}>("INSERT INTO operations(user_id,task_id,step_id,tool_id,tool_version,params_hash,risk,status,correlation_key) VALUES($1,$2,$3,'fixture',1,'hash','LOW','PREPARED',$4) RETURNING id",[owner,task,step!.id,randomUUID()]);
    const before=await readInternalMission(db,owner,task);
    expect(await controlInternalMission(db,{ownerId:owner,taskId:task,action:"CANCEL",expectedVersion:before!.version})).toEqual({kind:"UNSAFE_EFFECT"});
    expect(await readInternalMission(db,owner,task)).toEqual(before);
    const limits={dailyLimitMicrousd:100,monthlyLimitMicrousd:100,missionLimitMicrousd:100};
    const a=new PostgresControls(db,limits);
    const input={userId:owner,operationId:op!.id,attemptNo:1,quote:70,pricingVersion:"fixture",expectedEpoch:1};
    await expect(a.reserve(input)).rejects.toThrow("DISPATCH_DISABLED_OR_STALE");
    await db.query("UPDATE system_controls SET dispatch_enabled=true,control_epoch=1 WHERE user_id=$1",[owner]);
    const b=new PostgresControls(db,limits);
    const outcomes=await Promise.allSettled([a.reserve(input),b.reserve(input)]);
    const success=outcomes.filter((x):x is PromiseFulfilledResult<Awaited<ReturnType<typeof a.reserve>>>=>x.status==="fulfilled");
    expect(success).toHaveLength(1);const hold=success[0]!.value;
    expect(hold.bucketIds).toHaveLength(3);
    const snapshot=await readPostgresBudget(db,owner,limits);
    expect(snapshot.dispatchEnabled).toBe(true);
    expect(snapshot.buckets.map(b=>[b.reservedMicrousd,b.remainingMicrousd])).toEqual([[70,30],[70,30]]);
    expect((await readPostgresBudget(db,other,limits)).buckets.map(b=>b.reservedMicrousd)).toEqual([0,0]);
    const {rows}=await db.query<{reserved_microusd:string}>("SELECT reserved_microusd FROM budget_buckets WHERE user_id=$1",[owner]);
    expect(rows.map(x=>Number(x.reserved_microusd))).toEqual([70,70,70]);
    await expect(a.releaseBeforeDispatch(other,hold.id)).rejects.toThrow();
    await b.releaseBeforeDispatch(owner,hold.id);await a.releaseBeforeDispatch(owner,hold.id);
    const result=await db.query<{reserved_microusd:string}>("SELECT reserved_microusd FROM budget_buckets WHERE user_id=$1",[owner]);
    expect(result.rows.map(x=>Number(x.reserved_microusd))).toEqual([0,0,0]);
    expect((await readPostgresBudget(db,owner,limits)).buckets.map(b=>b.remainingMicrousd)).toEqual([100,100]);
    await db.query("UPDATE system_controls SET dispatch_enabled=false,control_epoch=2 WHERE user_id=$1",[owner]);
  });
});
