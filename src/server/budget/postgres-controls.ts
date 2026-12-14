import {createHash} from "node:crypto";
import type { AuthClient, AuthPool } from "../auth/identity.js";
import { dailyBucketKey, monthlyBucketKey, type BudgetLimits, type BudgetScope } from "./ledger.js";
type LockRow={id:string;amount_microusd:string;status:string;pricing_version:string;attempt_no:number;operation_id:string};
type Control={dispatch_enabled:boolean;control_epoch:number};
type Hold={id:string;bucketIds:string[];epoch:number;amount:number};
async function tx<T>(pool:AuthPool,fn:(db:AuthClient)=>Promise<T>):Promise<T>{
  const db=await pool.connect();try{await db.query("BEGIN");const result=await fn(db);await db.query("COMMIT");return result;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
/** A held reservation must name the daily/monthly buckets, and optionally its mission bucket. */
export function validBudgetIntentBuckets(value:unknown):value is string[]{
  return Array.isArray(value)&&value.length>=2&&value.length<=3&&
    value.every(id=>typeof id==="string"&&id.length>0)&&new Set(value).size===value.length;
}
function amount(n:number){if(!Number.isSafeInteger(n)||n<0)throw Error("INVALID_AMOUNT");return n;}
async function lockControl(db:AuthClient,userId:string){
  await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES($1,false,'bootstrap') ON CONFLICT(user_id) DO NOTHING",[userId]);
  const {rows:[r]}=await db.query<Control>("SELECT dispatch_enabled,control_epoch FROM system_controls WHERE user_id=$1 FOR UPDATE",[userId]);
  if(!r)throw Error("CONTROL_MISSING");return r;
}
/** Candidate durable budget service. An intent in the same PostgreSQL
 * transaction is NOT the separate journal required for external dispatch.
 * No provider may be called from this module; production paid gate stays off.
 */
export class PostgresControls {
  constructor(private readonly pool:AuthPool,private readonly limits:BudgetLimits){}
  /** Owner mutation. Disable never depends on provider availability.
   * Enable must be explicitly authorized by the authenticated HTTP boundary. */
  async setDispatch(input:{userId:string;enabled:boolean;requestId:string;reason:string|null;enablePermitted:boolean}){
    if(input.enabled&&!input.enablePermitted)throw new Error("DISPATCH_ACTIVATION_BLOCKED");
    return tx(this.pool,async db=>{
      const control=await lockControl(db,input.userId);
      const route="POST /api/v1/control/dispatch";
      const hash=createHash("sha256").update(JSON.stringify([input.enabled,input.reason])).digest("hex");
      const {rows:[prior]}=await db.query<{payload_hash:string}>("SELECT payload_hash FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3",[input.userId,route,input.requestId]);
      if(prior){
        if(prior.payload_hash!==hash)throw Error("IDEMPOTENCY_CONFLICT");
        // A replay reports current state, never re-applies a prior enable.
        return {dispatchEnabled:control.dispatch_enabled,controlEpoch:control.control_epoch,replayed:true};
      }
      if(input.enabled){
        await db.query("INSERT INTO execution_locks(lock_name) VALUES('brain') ON CONFLICT(lock_name) DO NOTHING");
        const {rows:[brain]}=await db.query<{owner:string|null}>("SELECT owner FROM execution_locks WHERE lock_name='brain' FOR UPDATE");
        const {rows:[pending]}=await db.query<{blocked:boolean}>("SELECT EXISTS(SELECT 1 FROM operations WHERE user_id=$1 AND status IN ('DISPATCHING','UNCERTAIN')) OR EXISTS(SELECT 1 FROM budget_reservations WHERE user_id=$1 AND status IN ('HELD','UNCERTAIN')) OR EXISTS(SELECT 1 FROM tasks WHERE user_id=$1 AND status='RECONCILING') AS blocked",[input.userId]);
        if(!brain||brain.owner!==null||pending?.blocked!==false)throw Error("RECONCILIATION_REQUIRED");
      }
      const {rows:[next]}=await db.query<Control>("UPDATE system_controls SET dispatch_enabled=$2,control_epoch=control_epoch+1,reason=$3,changed_by=$1::text,updated_at=clock_timestamp() WHERE user_id=$1::uuid RETURNING dispatch_enabled,control_epoch",[input.userId,input.enabled,input.reason]);
      if(!next)throw Error("CONTROL_MISSING");
      const result={dispatchEnabled:next.dispatch_enabled,controlEpoch:next.control_epoch,replayed:false};
      await db.query("INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,response_ref,status) VALUES($1,$2,$3,$4,$5,'COMPLETE')",[input.userId,route,input.requestId,hash,JSON.stringify(result)]);
      await db.query("INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,safe_metadata,occurred_at) VALUES($1,'OWNER',$2,'DISPATCH_CONTROL_CHANGED','CONTROL',$2,$3::jsonb,clock_timestamp())",[input.userId,input.userId,JSON.stringify({enabled:next.dispatch_enabled,epoch:next.control_epoch})]);
      return result;
    });
  }
  async reserve(input:{userId:string;operationId:string;attemptNo:number;quote:number;pricingVersion:string;expectedEpoch:number;lease?:{worker:string;taskFence:number;stepFence:number}}):Promise<Hold>{
    if(amount(input.quote)===0||!input.pricingVersion||!Number.isInteger(input.attemptNo)||input.attemptNo<1||input.attemptNo>4)throw Error("INVALID_RESERVATION");
    return tx(this.pool,async db=>{
      const control=await lockControl(db,input.userId);
      if(!control.dispatch_enabled||control.control_epoch!==input.expectedEpoch)throw Error("DISPATCH_DISABLED_OR_STALE");
      const {rows:[op]}=await db.query<{task_id:string;step_id:string;status:string}>("SELECT task_id,step_id,status FROM operations WHERE user_id=$1 AND id=$2",[input.userId,input.operationId]);
      if(!op)throw Error("OPERATION_MISSING");
      const {rows:[task]}=await db.query<{root_task_id:string|null;kind:string;status:string;lease_owner:string|null;fence:number;valid:boolean;allowed:boolean}>("SELECT root_task_id,kind,status,lease_owner,fence,COALESCE(lease_until>clock_timestamp(),false) AS valid,(pause_requested_at IS NULL AND cancel_requested_at IS NULL) AS allowed FROM tasks WHERE user_id=$1 AND id=$2 FOR UPDATE",[input.userId,op.task_id]);
      if(!task)throw Error("TASK_MISSING");
      const {rows:[step]}=await db.query<{status:string;lease_owner:string|null;fence:number;valid:boolean}>("SELECT status,lease_owner,fence,COALESCE(lease_until>clock_timestamp(),false) AS valid FROM steps WHERE user_id=$1 AND task_id=$2 AND id=$3 FOR UPDATE",[input.userId,op.task_id,op.step_id]);
      if(!step)throw Error("STEP_MISSING");
      const l=input.lease;
      if(l&&(task.status!=="RUNNING"||step.status!=="RUNNING"||!task.valid||!step.valid||!task.allowed||task.lease_owner!==l.worker||step.lease_owner!==l.worker||task.fence!==l.taskFence||step.fence!==l.stepFence))throw Error("RESERVATION_LEASE_LOST");
      const {rows:[lockedOp]}=await db.query<{status:string}>("SELECT status FROM operations WHERE user_id=$1 AND id=$2 FOR UPDATE",[input.userId,input.operationId]);
      if(!lockedOp||!["PREPARED","NOT_EXECUTED"].includes(lockedOp.status))throw Error("OPERATION_NOT_READY");
      const {rows:[previous]}=await db.query<LockRow>("SELECT id,amount_microusd,status,pricing_version,attempt_no,operation_id FROM budget_reservations WHERE user_id=$1 AND operation_id=$2 AND attempt_no=$3",[input.userId,input.operationId,input.attemptNo]);
      if(previous)throw Error("RESERVATION_EXISTS_RECONCILE_ONLY");
      const {rows:[prior]}=await db.query<{n:number;unsafe:boolean}>("SELECT count(*)::int AS n,COALESCE(bool_or(status NOT IN ('NOT_EXECUTED')),false) AS unsafe FROM operation_attempts WHERE user_id=$1 AND operation_id=$2",[input.userId,input.operationId]);
      if(!prior||prior.unsafe||prior.n+1!==input.attemptNo)throw Error("ATTEMPT_NOT_SAFE");
      const {rows:[clock]}=await db.query<{now:Date}>("SELECT clock_timestamp() AS now");
      if(!clock)throw Error("CLOCK_MISSING");
      const now=clock.now.getTime();
      const specs:{scope:BudgetScope;key:string;limit:number}[]=[
        {scope:"DAILY",key:dailyBucketKey(now),limit:this.limits.dailyLimitMicrousd},
        {scope:"MONTHLY",key:monthlyBucketKey(now),limit:this.limits.monthlyLimitMicrousd},
      ];
      if(task.root_task_id||task.kind==="MISSION")specs.push({scope:"MISSION",key:task.root_task_id??op.task_id,limit:this.limits.missionLimitMicrousd});
      const bucketIds:string[]=[];
      for(const spec of specs){
        await db.query("INSERT INTO budget_buckets(user_id,scope,bucket_key,limit_microusd,reserved_microusd,spent_microusd) VALUES($1,$2,$3,$4,0,0) ON CONFLICT(user_id,scope,bucket_key) DO NOTHING",[input.userId,spec.scope,spec.key,amount(spec.limit)]);
        const {rows:[b]}=await db.query<{id:string}>("UPDATE budget_buckets SET reserved_microusd=reserved_microusd+$4,version=version+1 WHERE user_id=$1 AND scope=$2 AND bucket_key=$3 AND spent_microusd+reserved_microusd+$4<=LEAST(limit_microusd,$5) RETURNING id",[input.userId,spec.scope,spec.key,input.quote,spec.limit]);
        if(!b)throw Error("INSUFFICIENT_BUDGET");bucketIds.push(b.id);
      }
      const {rows:[r]}=await db.query<{id:string}>("INSERT INTO budget_reservations(user_id,operation_id,attempt_no,amount_microusd,pricing_version,status) VALUES($1,$2,$3,$4,$5,'HELD') RETURNING id",[input.userId,input.operationId,input.attemptNo,input.quote,input.pricingVersion]);
      if(!r)throw Error("RESERVATION_MISSING");
      await db.query("INSERT INTO operation_attempts(user_id,operation_id,attempt_no,reservation_id,status,dispatch_authorized_epoch) VALUES($1,$2,$3,$4,'RESERVED',$5)",[input.userId,input.operationId,input.attemptNo,r.id,control.control_epoch]);
      await db.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at) VALUES($1,'SYSTEM','BUDGET_INTENT','RESERVATION',$2,$3::jsonb,clock_timestamp())",[input.userId,r.id,JSON.stringify({bucketIds,epoch:control.control_epoch,amount:input.quote})]);
      return {id:r.id,bucketIds,epoch:control.control_epoch,amount:input.quote};
    });
  }
  /** Only release a reserved attempt that never entered DISPATCHING.
   * An uncertain attempt cannot release funds. No external-effect API here. */
  async releaseBeforeDispatch(userId:string,reservationId:string):Promise<void>{
    await tx(this.pool,async db=>{
      await lockControl(db,userId);
      await releaseLockedHold(db,userId,reservationId);
    });
  }
}

/** Caller owns the system_controls row lock for this owner and transaction. */
export async function releaseLockedHold(db:AuthClient,userId:string,reservationId:string){
      const {rows:[r]}=await db.query<LockRow>("SELECT id,amount_microusd,status,pricing_version,attempt_no,operation_id FROM budget_reservations WHERE user_id=$1 AND id=$2",[userId,reservationId]);
      if(!r)throw Error("RESERVATION_MISSING");
      if(r.status==="RELEASED")return;
      const {rows:[op]}=await db.query<{task_id:string;step_id:string}>("SELECT task_id,step_id FROM operations WHERE user_id=$1 AND id=$2",[userId,r.operation_id]);
      if(!op)throw Error("OPERATION_MISSING");
      await db.query("SELECT id FROM tasks WHERE user_id=$1 AND id=$2 FOR UPDATE",[userId,op.task_id]);
      await db.query("SELECT id FROM steps WHERE user_id=$1 AND id=$2 AND task_id=$3 FOR UPDATE",[userId,op.step_id,op.task_id]);
      await db.query("SELECT id FROM operations WHERE user_id=$1 AND id=$2 FOR UPDATE",[userId,r.operation_id]);
      const {rows:[receipt]}=await db.query<{safe_metadata:{bucketIds:string[]}}>("SELECT safe_metadata FROM audit_events WHERE user_id=$1 AND resource_id=$2 AND event_type='BUDGET_INTENT'",[userId,r.id]);
      if(!receipt||!validBudgetIntentBuckets(receipt.safe_metadata?.bucketIds))throw Error("INTENT_MISSING");
      for(const id of receipt.safe_metadata.bucketIds){
        const {rows}=await db.query("UPDATE budget_buckets SET reserved_microusd=reserved_microusd-$3,version=version+1 WHERE user_id=$1 AND id=$2 AND reserved_microusd>=$3 RETURNING id",[userId,id,r.amount_microusd]);
        if(rows.length!==1)throw Error("BUCKET_MISMATCH");
      }
      const {rows}=await db.query("UPDATE operation_attempts SET status='NOT_EXECUTED',finished_at=clock_timestamp() WHERE user_id=$1 AND reservation_id=$2 AND status='RESERVED' AND dispatch_started_at IS NULL RETURNING id",[userId,r.id]);
      if(rows.length!==1)throw Error("DISPATCH_MAY_HAVE_OCCURRED");
      const {rows:released}=await db.query("UPDATE budget_reservations SET status='RELEASED',settled_at=clock_timestamp() WHERE user_id=$1 AND id=$2 AND status='HELD' RETURNING id",[userId,r.id]);
      if(released.length!==1)throw Error("RESERVATION_NOT_HELD");
      await db.query("UPDATE operations SET status='NOT_EXECUTED',version=version+1 WHERE user_id=$1 AND id=$2 AND status='PREPARED'",[userId,r.operation_id]);
      await db.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,occurred_at) VALUES($1,'SYSTEM','BUDGET_RELEASED','RESERVATION',$2,clock_timestamp())",[userId,r.id]);
 }
