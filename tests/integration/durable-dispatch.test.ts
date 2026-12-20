import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import {DurableDispatch} from "../../src/server/budget/durable-dispatch.js";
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
async function fixture(options:{enforceLimits?:boolean;quote?:number;epoch?:number}={}){
  const {rows:[t]}=await db.query<{id:string}>("INSERT INTO tasks(user_id,kind,title,objective,acceptance,status,lease_owner,lease_until,fence) VALUES($1,'CHAT','Fixture','Test','{}','RUNNING',$2,clock_timestamp()+interval '10 minutes',1) RETURNING id",[owner,lease.worker]);
  const {rows:[p]}=await db.query<{id:string}>("INSERT INTO plan_versions(user_id,task_id,version_no,objective,expected_result,criteria,dependencies,constraints,hypotheses,strategy,alternatives,estimated_cost_microusd,review_condition,reason) VALUES($1,$2,1,'test','test','[]','[]','[]','[]','test','[]',100,'test','test') RETURNING id",[owner,t!.id]);
  const {rows:[s]}=await db.query<{id:string}>("INSERT INTO steps(user_id,task_id,plan_version_id,step_key,kind,status,lease_owner,lease_until,fence) VALUES($1,$2,$3,'brain','COGNITIVE','RUNNING',$4,clock_timestamp()+interval '10 minutes',1) RETURNING id",[owner,t!.id,p!.id,lease.worker]);
  const {rows:[o]}=await db.query<{id:string}>("INSERT INTO operations(user_id,task_id,step_id,tool_id,tool_version,params_hash,risk,status,correlation_key) VALUES($1,$2,$3,'brain.generate',1,'fixture','LOW','PREPARED',$4) RETURNING id",[owner,t!.id,s!.id,randomUUID()]);
  const hold=await new PostgresControls(db,{...limits,enforceLimits:options.enforceLimits}).reserve({userId:owner,operationId:o!.id,attemptNo:1,quote:options.quote??100,pricingVersion:"fixture-price",expectedEpoch:options.epoch??1});
  const ref={userId:owner,operationId:o!.id,attemptNo:1,reservationId:hold.id};
  return {ref,hold};
}
describe.runIf(enabled)("Durable dispatch and settlement, no provider network",()=>{
  beforeAll(async()=>{db=new Pg({connectionString:url!});
    await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Fixture','ACTIVE')",[owner,owner]);
    await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,control_epoch,changed_by) VALUES($1,true,1,'fixture')",[owner]);
  });
  afterAll(async()=>{if(db)await db.end();});
  it("requires journal intent, fences workers, serializes brain and settles one charge",async()=>{
    const a=new DurableDispatch(db,journal),b=new DurableDispatch(db,journal);
    const first=await fixture(),second=await fixture();
    await expect(a.authorize(first.ref,lease,100,"fixture-price")).rejects.toThrow("JOURNAL_EVIDENCE_REQUIRED");
    for(const f of [first,second])await journal.appendIntent({operationId:f.ref.operationId,attemptNo:1,maxCostMicrousd:100,recordedAt:1,metadata:{reservationId:f.ref.reservationId,pricingVersion:"fixture-price"}});
    expect(await a.authorize(first.ref,{...lease,stepFence:9},100,"fixture-price")).toBe(false);
    const race=await Promise.all([a.authorize(first.ref,lease,100,"fixture-price"),b.authorize(first.ref,lease,100,"fixture-price")]);
    expect(race.filter(Boolean)).toHaveLength(1);
    expect(await b.authorize(second.ref,lease,100,"fixture-price")).toBe(false);
    await expect(new PostgresControls(db,limits).releaseBeforeDispatch(owner,first.ref.reservationId)).rejects.toThrow();
    await a.markUncertain(first.ref);
    expect(await b.authorize(second.ref,lease,100,"fixture-price")).toBe(false);
    await expect(a.settle(first.ref)).rejects.toThrow("JOURNAL_EVIDENCE_REQUIRED");
    const original=await journal.appendReceipt({operationId:first.ref.operationId,attemptNo:1,state:"UNCERTAIN",recordedAt:2,
      metadata:{reservationId:first.ref.reservationId,pricingVersion:"fixture-price"}});
    await expect(a.settle(first.ref)).rejects.toThrow("CONFIRMED_COST_REQUIRED");
    expect(await b.authorize(second.ref,lease,100,"fixture-price")).toBe(false);
    const late={operationId:first.ref.operationId,attemptNo:1,recordedAt:3,reservationId:first.ref.reservationId,
      pricingVersion:"fixture-price",actualMicrousd:35,accuracy:"REPORTED" as const,resultHash:"a".repeat(64)};
    await expect(journal.appendLateReceipt({...late,reservationId:second.ref.reservationId})).rejects.toThrow("LATE_RECEIPT_EVIDENCE_INVALID");
    await expect(journal.appendLateReceipt({...late,resultHash:"bad"})).rejects.toThrow("LATE_RECEIPT_EVIDENCE_INVALID");
    const proof=await journal.appendLateReceipt(late);
    expect(await journal.appendLateReceipt({...late,recordedAt:4})).toEqual(proof);
    await expect(journal.appendLateReceipt({...late,actualMicrousd:36})).rejects.toThrow("JOURNAL_CONFLICT");
    expect(await journal.getReceipt(first.ref.operationId,1)).toEqual(original);
    expect(proof.metadata.uncertainReceiptHash).toBe(original.hash);
    const settled=await Promise.all([a.settle(first.ref),b.settle(first.ref)]);
    expect(settled.filter(x=>!x.duplicate)).toHaveLength(1);
    const {rows:[cost]}=await db.query<{n:number;total:string}>("SELECT count(*)::int AS n,sum(amount_microusd) AS total FROM cost_ledger WHERE user_id=$1",[owner]);
    expect(cost?.n).toBe(1);expect(Number(cost?.total)).toBe(35);
    expect(await b.authorize(second.ref,lease,100,"fixture-price")).toBe(true);
    await journal.appendReceipt({operationId:second.ref.operationId,attemptNo:1,state:"CONFIRMED",recordedAt:3,metadata:{reservationId:second.ref.reservationId,pricingVersion:"fixture-price",actualMicrousd:120,accuracy:"VERIFIED"}});
    expect(await b.settle(second.ref)).toEqual({duplicate:false,overrun:true});
    const {rows:[control]}=await db.query<{dispatch_enabled:boolean;control_epoch:number}>("SELECT dispatch_enabled,control_epoch FROM system_controls WHERE user_id=$1",[owner]);
    expect(control).toMatchObject({dispatch_enabled:false,control_epoch:2});
    const {rows:buckets}=await db.query<{reserved_microusd:string;spent_microusd:string}>("SELECT reserved_microusd,spent_microusd FROM budget_buckets WHERE user_id=$1",[owner]);
    expect(buckets.map(x=>[Number(x.reserved_microusd),Number(x.spent_microusd)])).toEqual([[0,155],[0,155]]);
    const controls=new PostgresControls(db,limits);
    const enable={userId:owner,enabled:true,requestId:"fixture-enable",reason:null,enablePermitted:true};
    await expect(controls.setDispatch({...enable,enablePermitted:false})).rejects.toThrow("DISPATCH_ACTIVATION_BLOCKED");
    // Settled money alone does not finalize the task. Re-enable is correctly
    // refused until the previous result is reconciled. Fixture-only projection.
    await expect(controls.setDispatch(enable)).rejects.toThrow("RECONCILIATION_REQUIRED");
    await db.query("UPDATE tasks t SET status='COMPLETED' WHERE t.user_id=$1 AND t.status='RECONCILING' AND EXISTS(SELECT 1 FROM operations o WHERE o.user_id=t.user_id AND o.task_id=t.id AND o.status='CONFIRMED')",[owner]);
    expect(await controls.setDispatch(enable)).toMatchObject({dispatchEnabled:true,controlEpoch:3});
    const stop={userId:owner,enabled:false,requestId:"fixture-stop",reason:null,enablePermitted:false};
    expect(await controls.setDispatch(stop)).toMatchObject({dispatchEnabled:false,controlEpoch:4});
    expect(await controls.setDispatch(enable)).toMatchObject({dispatchEnabled:false,controlEpoch:4,replayed:true});
    await expect(controls.setDispatch({...stop,reason:"changed"})).rejects.toThrow("IDEMPOTENCY_CONFLICT");
  });
  it("accounting-only reserves above existing caps without stopping on an authenticated overrun",async()=>{
    const {rows:[control]}=await db.query<{control_epoch:number}>("UPDATE system_controls SET dispatch_enabled=true,control_epoch=control_epoch+1 WHERE user_id=$1 RETURNING control_epoch",[owner]);
    const f=await fixture({enforceLimits:false,quote:2000,epoch:control!.control_epoch});
    const dispatch=new DurableDispatch(db,journal);
    await journal.appendIntent({operationId:f.ref.operationId,attemptNo:1,maxCostMicrousd:2000,recordedAt:1,metadata:{reservationId:f.ref.reservationId,pricingVersion:"fixture-price"}});
    expect(await dispatch.authorize(f.ref,lease,2000,"fixture-price")).toBe(true);
    await journal.appendReceipt({operationId:f.ref.operationId,attemptNo:1,state:"CONFIRMED",recordedAt:2,metadata:{reservationId:f.ref.reservationId,pricingVersion:"fixture-price",actualMicrousd:2500,accuracy:"VERIFIED"}});
    expect(await dispatch.settle(f.ref)).toEqual({duplicate:false,overrun:true});
    expect(await dispatch.settle(f.ref)).toEqual({duplicate:true,overrun:true});
    const {rows:[after]}=await db.query("SELECT dispatch_enabled,control_epoch FROM system_controls WHERE user_id=$1",[owner]);
    expect(after).toMatchObject({dispatch_enabled:true,control_epoch:control!.control_epoch});
    const {rows:[charge]}=await db.query<{n:number;total:string}>("SELECT count(*)::int AS n,sum(amount_microusd)::text AS total FROM cost_ledger WHERE user_id=$1 AND operation_id=$2",[owner,f.ref.operationId]);
    expect(charge).toMatchObject({n:1,total:"2500"});
  });
});
