import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {beforeAll,afterAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {makeChatHistory} from "../../src/server/chat/history.js";
import {readConversationEvents} from "../../src/server/chat/events.js";
import {createInternalMission,claimInternalMission,finishInternalStep} from "../../src/server/queue/internal-mission.js";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const url=process.env.DATABASE_URL;
if(enabled&&(!url||!/^postgres:\/\/postgres:ci-password@localhost:5432\/aion_ci$/.test(url)))throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>Pool};
const owner=randomUUID(),other=randomUUID();
let db:Pool,sourceId:string,conversationId:string;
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
    sourceId=body.messageId;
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
    }finally{await restarted.end();}
  });
  it("reserves once across workers and releases only undispatched attempts",async()=>{
    const task=await createInternalMission(db,owner,sourceId);
    const {rows:[step]}=await db.query<{id:string}>("SELECT id FROM steps WHERE task_id=$1 AND step_key='READ'",[task]);
    const {rows:[op]}=await db.query<{id:string}>("INSERT INTO operations(user_id,task_id,step_id,tool_id,tool_version,params_hash,risk,status,correlation_key) VALUES($1,$2,$3,'fixture',1,'hash','LOW','PREPARED',$4) RETURNING id",[owner,task,step!.id,randomUUID()]);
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
    const {rows}=await db.query<{reserved_microusd:string}>("SELECT reserved_microusd FROM budget_buckets WHERE user_id=$1",[owner]);
    expect(rows.map(x=>Number(x.reserved_microusd))).toEqual([70,70,70]);
    await expect(a.releaseBeforeDispatch(other,hold.id)).rejects.toThrow();
    await b.releaseBeforeDispatch(owner,hold.id);await a.releaseBeforeDispatch(owner,hold.id);
    const result=await db.query<{reserved_microusd:string}>("SELECT reserved_microusd FROM budget_buckets WHERE user_id=$1",[owner]);
    expect(result.rows.map(x=>Number(x.reserved_microusd))).toEqual([0,0,0]);
    await db.query("UPDATE system_controls SET dispatch_enabled=false,control_epoch=2 WHERE user_id=$1",[owner]);
  });
});
