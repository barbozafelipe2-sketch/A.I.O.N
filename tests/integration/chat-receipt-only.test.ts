import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import {DurableDispatch} from "../../src/server/budget/durable-dispatch.js";
import {settleHeldChatReceiptOnly} from "../../src/server/queue/chat-receipt-only.js";
const enabled=process.env.AION_AUTH_DB_TEST==="1",url=process.env.DATABASE_URL;
if(enabled&&url!=="postgres://postgres:ci-password@localhost:5432/aion_ci")throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>Pool};
let db:Pool;
const owner=randomUUID();
const limits={dailyLimitMicrousd:1000,monthlyLimitMicrousd:1000,missionLimitMicrousd:1000};
const lease={worker:"fixture-paid-proof",taskFence:1,stepFence:1};
const data=new Map<string,string>();
const driver={get:async(k:string)=>data.get(k)??null,set:async(k:string,v:string)=>{if(data.has(k))return {modified:false};data.set(k,v);return {modified:true};},list:async()=>({blobs:[...data.keys()].map(key=>({key}))})};
const journal=new BlobJournal(driver);
async function fixture(){
  const {rows:[conversation]}=await db.query<{id:string}>("INSERT INTO conversations(user_id,kind) VALUES($1,'CHAT') RETURNING id",[owner]);
  const {rows:[t]}=await db.query<{id:string}>("INSERT INTO tasks(user_id,kind,title,objective,acceptance,status,lease_owner,lease_until,fence,active_plan_version,conversation_id) VALUES($1,'CHAT','Fixture','Test','{}','RUNNING',$2,clock_timestamp()+interval '10 minutes',1,1,$3) RETURNING id",[owner,lease.worker,conversation!.id]);
  const {rows:[p]}=await db.query<{id:string}>("INSERT INTO plan_versions(user_id,task_id,version_no,objective,expected_result,criteria,dependencies,constraints,hypotheses,strategy,alternatives,estimated_cost_microusd,review_condition,reason) VALUES($1,$2,1,'test','test','[]','[]','[]','[]','test','[]',100,'test','test') RETURNING id",[owner,t!.id]);
  const {rows:[s]}=await db.query<{id:string}>("INSERT INTO steps(user_id,task_id,plan_version_id,step_key,kind,status,lease_owner,lease_until,fence) VALUES($1,$2,$3,'brain','COGNITIVE','RUNNING',$4,clock_timestamp()+interval '10 minutes',1) RETURNING id",[owner,t!.id,p!.id,lease.worker]);
  const {rows:[o]}=await db.query<{id:string}>("INSERT INTO operations(user_id,task_id,step_id,tool_id,tool_version,params_hash,risk,status,correlation_key) VALUES($1,$2,$3,'brain.generate',1,'fixture','LOW','PREPARED',$4) RETURNING id",[owner,t!.id,s!.id,randomUUID()]);
  const hold=await new PostgresControls(db,limits).reserve({userId:owner,operationId:o!.id,attemptNo:1,quote:100,pricingVersion:"fixture-price",expectedEpoch:1});
  const ref={userId:owner,operationId:o!.id,attemptNo:1,reservationId:hold.id};
  return {ref,hold};
}
describe.runIf(enabled)("independent receipt recovery for the exact expired holder",()=>{
  beforeAll(async()=>{db=new Pg({connectionString:url!});
    await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Fixture','ACTIVE')",[owner,owner]);
    await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,control_epoch,changed_by) VALUES($1,true,1,'fixture')",[owner]);
  });
  afterAll(async()=>{if(db)await db.end();});
  it("never detaches absent/unknown proof; settles exact confirmed late receipt once without retrying",async()=>{
    const dispatch=new DurableDispatch(db,journal);
    const first=await fixture(),second=await fixture();
    const meta={reservationId:first.ref.reservationId,pricingVersion:"fixture-price"};
    for(const f of [first,second])await journal.appendIntent({operationId:f.ref.operationId,attemptNo:1,maxCostMicrousd:100,recordedAt:1,metadata:{reservationId:f.ref.reservationId,pricingVersion:"fixture-price"}});
    expect(await dispatch.authorize(first.ref,lease,100,"fixture-price")).toBe(true);
    expect(await settleHeldChatReceiptOnly(db,journal,owner)).toBe(false);
    await dispatch.markUncertain(first.ref);
    expect(await settleHeldChatReceiptOnly(db,journal,owner)).toBe(false);
    expect(await dispatch.authorize(second.ref,lease,100,"fixture-price")).toBe(false);
    await journal.appendReceipt({operationId:first.ref.operationId,attemptNo:1,state:"UNCERTAIN",recordedAt:2,metadata:meta});
    expect(await settleHeldChatReceiptOnly(db,journal,owner)).toBe(false);
    const {rows:[unknown]}=await db.query<{status:string;owner:string}>("SELECT r.status,l.owner FROM budget_reservations r CROSS JOIN execution_locks l WHERE r.id=$1 AND l.lock_name='brain'",[first.ref.reservationId]);
    expect(unknown).toEqual({status:"UNCERTAIN",owner:first.ref.operationId});
    await journal.appendLateReceipt({...meta,operationId:first.ref.operationId,attemptNo:1,recordedAt:3,actualMicrousd:35,accuracy:"REPORTED",resultHash:"a".repeat(64)});
    expect(await settleHeldChatReceiptOnly(db,journal,randomUUID())).toBe(false);
    await db.query("UPDATE system_controls SET dispatch_enabled=false WHERE user_id=$1",[owner]);
    expect(await settleHeldChatReceiptOnly(db,journal,owner)).toBe(false);
    await db.query("UPDATE system_controls SET dispatch_enabled=true WHERE user_id=$1",[owner]);
    await db.query("UPDATE tasks SET lease_until=clock_timestamp()+interval '2 minutes' WHERE id=(SELECT task_id FROM operations WHERE id=$1)",[first.ref.operationId]);
    expect(await settleHeldChatReceiptOnly(db,journal,owner)).toBe(false);
    await db.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '2 minutes' WHERE id=(SELECT task_id FROM operations WHERE id=$1)",[first.ref.operationId]);
    await db.query("CREATE OR REPLACE FUNCTION fixture_fail_projection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture projection failed'; END; $$");
    try{
      await db.query("CREATE TRIGGER fixture_projection BEFORE INSERT ON conversation_events FOR EACH ROW EXECUTE FUNCTION fixture_fail_projection()");
      await expect(settleHeldChatReceiptOnly(db,journal,owner)).rejects.toThrow("fixture projection failed");
      const {rows:[afterFailure]}=await db.query<{owner:string;charges:number}>("SELECT owner,(SELECT count(*)::int FROM cost_ledger WHERE operation_id=$1) AS charges FROM execution_locks WHERE lock_name='brain'",[first.ref.operationId]);
      expect(afterFailure).toEqual({owner:first.ref.operationId,charges:0});
    }finally{
      await db.query("DROP TRIGGER IF EXISTS fixture_projection ON conversation_events");
      await db.query("DROP FUNCTION IF EXISTS fixture_fail_projection()");
    }
    expect(await settleHeldChatReceiptOnly(db,journal,owner)).toBe(true);
    expect(await settleHeldChatReceiptOnly(db,journal,owner)).toBe(false);
    expect(await dispatch.authorize(second.ref,lease,100,"fixture-price")).toBe(true);
    expect(await settleHeldChatReceiptOnly(db,journal,owner)).toBe(false);
    expect(await dispatch.settle(first.ref)).toMatchObject({duplicate:true});
    const {rows:[result]}=await db.query<{n:number;total:string;status:string;current_owner:string}>(
      "SELECT count(c.*)::int AS n,sum(c.amount_microusd) AS total,t.status,l.owner AS current_owner FROM cost_ledger c JOIN operations o ON o.user_id=c.user_id AND o.id=c.operation_id JOIN tasks t ON t.user_id=o.user_id AND t.id=o.task_id CROSS JOIN execution_locks l WHERE c.operation_id=$1 AND l.lock_name='brain' GROUP BY t.status,l.owner",[first.ref.operationId]);
    expect(result).toEqual({n:1,total:"35",status:"PARTIAL",current_owner:second.ref.operationId});
    // Settle the second synthetic call so this suite does not leave the
    // shared fixture brain locked for the next integration file.
    await journal.appendReceipt({operationId:second.ref.operationId,attemptNo:1,state:"CONFIRMED",recordedAt:4,
      metadata:{reservationId:second.ref.reservationId,pricingVersion:"fixture-price",actualMicrousd:25,accuracy:"REPORTED"}});
    expect(await dispatch.settle(second.ref)).toMatchObject({duplicate:false,overrun:false});
  });
});
