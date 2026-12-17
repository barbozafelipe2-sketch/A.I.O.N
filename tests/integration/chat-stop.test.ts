import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {stopChat} from "../../src/server/chat/stop.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const url=process.env.DATABASE_URL;
if(enabled&&url!=="postgres://postgres:ci-password@localhost:5432/aion_ci")throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>Pool};

describe.runIf(enabled)("durable chat stop",()=>{
  let db:Pool;
  beforeAll(()=>{db=new Pg({connectionString:url!});});
  afterAll(async()=>{if(db)await db.end();});
  async function fixture(status:string,lease:string|null=null){
    const userId=randomUUID(),conversation=randomUUID(),messageId=randomUUID(),taskId=randomUUID();
    await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1::uuid,'fixture',$1::uuid::text,'Stop fixture','ACTIVE')",[userId]);
    await db.query("INSERT INTO conversations(id,user_id,kind) VALUES($1,$2,'MAIN')",[conversation,userId]);
    await db.query("INSERT INTO messages(id,user_id,conversation_id,role,status,seq,content_text) VALUES($1,$2,$3,'USER','RECEIVED',1,'Stop fixture')",[messageId,userId,conversation]);
    await db.query(`INSERT INTO tasks(id,user_id,conversation_id,source_message_id,kind,title,objective,acceptance,status,lease_owner,lease_until,fence)
       VALUES($1,$2,$3,$4,'CHAT','Fixture','Fixture','{}',$5,$6,CASE WHEN $6::text IS NULL THEN NULL ELSE clock_timestamp()+interval '2 minutes' END,7)`,
    [taskId,userId,conversation,messageId,status,lease]);
    return {userId,projectId:null,messageId,taskId,conversation};
  }
  it("immediately stops a queued chat once, even while dispatch is paused; scope mismatches do not mutate",async()=>{
    const f=await fixture("QUEUED");
    expect(await stopChat(db,{...f,userId:randomUUID()})).toBeNull();
    expect(await stopChat(db,{...f,projectId:randomUUID()})).toBeNull();
    expect(await stopChat(db,{...f,messageId:randomUUID()})).toBeNull();
    const outcomes=await Promise.all([stopChat(db,f),stopChat(db,f)]);
    expect(outcomes).toEqual([{status:"CANCELLED",local:"STOPPED",provider:"NOT_REQUESTED"},
      {status:"CANCELLED",local:"STOPPED",provider:"NOT_REQUESTED"}]);
    expect((await db.query("SELECT status,fence,version FROM tasks WHERE id=$1",[f.taskId])).rows).toEqual([{status:"CANCELLED",fence:8,version:2}]);
    const effects=await db.query("SELECT (SELECT count(*)::int FROM audit_events WHERE resource_id=$1) AS audit,(SELECT count(*)::int FROM outbox WHERE user_id=$2) AS wakes",[f.taskId,f.userId]);
    expect(effects.rows).toEqual([{audit:1,wakes:0}]);
  });
  it.each([["RUNNING","active-worker"],["RECONCILING",null]])("requests stop in %s without clearing execution state",async(status,lease)=>{
    const f=await fixture(status,lease);
    expect(await stopChat(db,f)).toEqual({status,local:"REQUESTED",provider:"NOT_CONFIRMED"});
    expect(await stopChat(db,f)).toEqual({status,local:"REQUESTED",provider:"NOT_CONFIRMED"});
    expect((await db.query(`SELECT status,lease_owner,fence,version,cancel_requested_at IS NOT NULL AS requested
       FROM tasks WHERE id=$1`,[f.taskId])).rows).toEqual([{status,lease_owner:lease,fence:7,version:2,requested:true}]);
    const {rows}=await db.query("SELECT count(*)::int AS n FROM audit_events WHERE resource_id=$1",[f.taskId]);
    expect(rows).toEqual([{n:1}]);
  });
  it("preserves the original uncertain provider hold and an operation-owned lock",async()=>{
    const f=await fixture("RECONCILING");
    const plan=randomUUID(),step=randomUUID(),op=randomUUID(),reservation=randomUUID();
    await db.query(`INSERT INTO plan_versions(id,user_id,task_id,version_no,objective,expected_result,criteria,
      dependencies,constraints,hypotheses,strategy,alternatives,estimated_cost_microusd,review_condition,reason)
      VALUES($1,$2,$3,1,'fixture','fixture','[]','[]','[]','[]','fixture','[]',20,'fixture','fixture')`,[plan,f.userId,f.taskId]);
    await db.query(`INSERT INTO steps(id,user_id,task_id,plan_version_id,step_key,kind,status)
      VALUES($1,$2,$3,$4,'fixture','COGNITIVE','RECONCILING')`,[step,f.userId,f.taskId,plan]);
    await db.query(`INSERT INTO operations(id,user_id,task_id,step_id,tool_id,tool_version,params_hash,risk,status,correlation_key)
      VALUES($1,$2,$3,$4,'brain.generate',1,'fixture','READ','UNCERTAIN',$1::uuid::text)`,[op,f.userId,f.taskId,step]);
    await db.query(`INSERT INTO budget_reservations(id,user_id,operation_id,attempt_no,amount_microusd,pricing_version,status)
      VALUES($1,$2,$3,1,20,'fixture','UNCERTAIN')`,[reservation,f.userId,op]);
    const lockName="fixture-stop-"+op;
    await db.query("INSERT INTO execution_locks(lock_name,owner,fence) VALUES($1,$2,12)",[lockName,op]);
    try{
      expect(await stopChat(db,f)).toEqual({status:"RECONCILING",local:"REQUESTED",provider:"NOT_CONFIRMED"});
      expect((await db.query("SELECT owner,fence FROM execution_locks WHERE lock_name=$1",[lockName])).rows).toEqual([{owner:op,fence:12}]);
      expect((await db.query("SELECT status,amount_microusd::text AS amount FROM budget_reservations WHERE id=$1",[reservation])).rows)
        .toEqual([{status:"UNCERTAIN",amount:"20"}]);
      expect((await db.query("SELECT status FROM operations WHERE id=$1",[op])).rows).toEqual([{status:"UNCERTAIN"}]);
      expect((await db.query("SELECT count(*)::int AS n FROM cost_ledger WHERE user_id=$1",[f.userId])).rows).toEqual([{n:0}]);
    }finally{await db.query("DELETE FROM execution_locks WHERE lock_name=$1 AND owner=$2",[lockName,op]);}
  });
  it("does not change a completed answer",async()=>{
    const f=await fixture("COMPLETED");
    expect(await stopChat(db,f)).toEqual({status:"COMPLETED",local:"ALREADY_FINISHED",provider:"NOT_REQUESTED"});
    expect((await db.query("SELECT status,version,cancel_requested_at FROM tasks WHERE id=$1",[f.taskId])).rows)
      .toEqual([{status:"COMPLETED",version:1,cancel_requested_at:null}]);
  });
});
