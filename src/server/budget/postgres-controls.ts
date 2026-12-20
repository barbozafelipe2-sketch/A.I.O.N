import {createHash} from "node:crypto";
import {carryForwardHeld} from "./carry-forward.js";
import {assertRecentDurableSession} from "../auth/session-management.js";
import type {SessionRecord} from "../auth/session.js";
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
type MissionPolicy={id:string;version:number;limit_microusd:string};
async function activeMissionPolicy(db:AuthClient,userId:string,missionId:string,now:Date):Promise<MissionPolicy|undefined>{
  const {rows}=await db.query<MissionPolicy>(
    "SELECT id,version,limit_microusd::text FROM budget_limits WHERE user_id=$1 AND scope='MISSION' AND scope_ref=$2 AND period_key IS NULL AND effective_from<=$3 ORDER BY effective_from DESC,version DESC,id DESC LIMIT 1",[userId,missionId,now]);
  return rows[0];
}
async function missionPolicy(db:AuthClient,userId:string,missionId:string,now:Date,defaultLimit:number){
  const {rows:[root]}=await db.query("SELECT id FROM tasks WHERE user_id=$1 AND id=$2 AND kind='MISSION' AND root_task_id IS NULL",[userId,missionId]);
  if(!root)throw Error("MISSION_BUDGET_SCOPE_INVALID");
  let policy=await activeMissionPolicy(db,userId,missionId,now);
  if(!policy){
    const {rows:[created]}=await db.query<MissionPolicy>(
      "INSERT INTO budget_limits(user_id,scope,scope_ref,limit_microusd,effective_from,version) VALUES($1,'MISSION',$2,LEAST($3::bigint,COALESCE((SELECT limit_microusd FROM budget_buckets WHERE user_id=$1 AND scope='MISSION' AND bucket_key=$2),$3::bigint)),$4,1) RETURNING id,version,limit_microusd::text",[userId,missionId,amount(defaultLimit),now]);
    policy=created;
  }
  if(!policy||!Number.isSafeInteger(policy.version)||policy.version<1)throw Error("MISSION_BUDGET_POLICY_INVALID");
  const policyLimit=amount(Number(policy.limit_microusd));
  return {id:policy.id,version:policy.version,policyLimit,limit:Math.min(policyLimit,amount(defaultLimit))};
}
/** The original intent and actual owner/root bucket binding must agree.
 * Old holds without edge rows may still be reconciled using their intent. */
export async function assertBoundBudgetBuckets(db:AuthClient,userId:string,reservationId:string,operationId:string,heldAmount:number){
  const {rows:intents}=await db.query<{safe_metadata:{bucketIds:unknown;amount:unknown;enforceLimits?:boolean;missionPolicy?:{id:string;version:number;policyLimit:number;limit:number}}}>(
    "SELECT safe_metadata FROM audit_events WHERE user_id=$1 AND resource_id=$2 AND event_type='BUDGET_INTENT'",[userId,reservationId]);
  const intent=intents[0]?.safe_metadata;
  if(!intent||intents.length!==1||!validBudgetIntentBuckets(intent.bucketIds)||intent.amount!==heldAmount)throw Error("BUDGET_INTENT_MISSING");
  const ids=intent.bucketIds;
  const {rows:[task]}=await db.query<{id:string;kind:string;root_task_id:string|null}>(
    "SELECT t.id,t.kind,t.root_task_id FROM operations o JOIN tasks t ON t.user_id=o.user_id AND t.id=o.task_id WHERE o.user_id=$1 AND o.id=$2",[userId,operationId]);
  if(!task)throw Error("BUDGET_SCOPE_MISSING");
  const root=task.root_task_id??(task.kind==="MISSION"?task.id:null);
  const {rows:buckets}=await db.query<{id:string;scope:string;bucket_key:string;reserved_microusd:string}>(
    "SELECT id,scope,bucket_key,reserved_microusd::text FROM budget_buckets WHERE user_id=$1 AND id=ANY($2::uuid[])",[userId,ids]);
  const day=buckets.find(b=>b.scope==="DAILY"),month=buckets.find(b=>b.scope==="MONTHLY"),mission=buckets.find(b=>b.scope==="MISSION");
  if(buckets.length!==ids.length||ids.length!==(root?3:2)||!day||!month||day.bucket_key.slice(0,7)!==month.bucket_key||
    (root?mission?.bucket_key!==root:mission!==undefined)||
    buckets.some(b=>!Number.isSafeInteger(Number(b.reserved_microusd))||Number(b.reserved_microusd)<heldAmount))throw Error("BUDGET_BUCKET_SCOPE_MISMATCH");
  const {rows:edges}=await db.query<{bucket_id:string;amount_microusd:string}>(
    "SELECT bucket_id,amount_microusd::text FROM reservation_buckets WHERE reservation_id=$1",[reservationId]);
  if(edges.length&&(edges.length!==ids.length||edges.some(e=>!ids.includes(e.bucket_id)||Number(e.amount_microusd)!==heldAmount)))
    throw Error("BUDGET_RESERVATION_EDGE_MISMATCH");
  return {ids,root,policy:intent.missionPolicy,hasEdges:edges.length>0,enforceLimits:intent.enforceLimits!==false};
}
export async function currentMissionPolicyMatches(db:AuthClient,userId:string,binding:Awaited<ReturnType<typeof assertBoundBudgetBuckets>>){
  if(!binding.root)return true;
  if(!binding.policy||!binding.hasEdges)return false;
  const {rows:[clock]}=await db.query<{now:Date}>("SELECT clock_timestamp() AS now");
  if(!clock)return false;
  const current=await activeMissionPolicy(db,userId,binding.root,clock.now);
  return !!current&&current.id===binding.policy.id&&current.version===binding.policy.version&&
    Number(current.limit_microusd)===binding.policy.policyLimit;
}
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
  async setDispatch(input:{userId:string;enabled:boolean;requestId:string;reason:string|null;enablePermitted:boolean;session?:SessionRecord}){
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
        // Production HTTP always passes the authenticated session. Internal
        // fixture callers retain the pre-existing service contract.
        if(input.session)await assertRecentDurableSession(db,input.userId,input.session);
        await db.query("INSERT INTO execution_locks(lock_name) VALUES('brain') ON CONFLICT(lock_name) DO NOTHING");
        const {rows:[brain]}=await db.query<{owner:string|null}>("SELECT owner FROM execution_locks WHERE lock_name='brain' FOR UPDATE");
        // Only isolated local artifact work is eligible. External providers
        // have no certified maximum actual liability here, so fail closed.
        const {rows:[pending]}=await db.query<{blocked:boolean;isolated:{reservationId:string;operationId:string}[]}>(`
          WITH isolated AS (
            SELECT o.id AS operation_id,t.id AS task_id,r.id AS reservation_id
              FROM operations o JOIN tasks t ON t.user_id=o.user_id AND t.id=o.task_id
              JOIN steps s ON s.user_id=o.user_id AND s.task_id=t.id AND s.id=o.step_id
              JOIN budget_reservations r ON r.user_id=o.user_id AND r.operation_id=o.id
              JOIN operation_attempts a ON a.user_id=o.user_id AND a.operation_id=o.id AND a.reservation_id=r.id AND a.attempt_no=r.attempt_no
             WHERE o.user_id=$1 AND o.tool_id='mission.artifact' AND o.risk='LOW' AND o.status='UNCERTAIN'
               AND t.kind='MISSION' AND t.root_task_id IS NULL AND t.parent_task_id IS NULL
               AND t.authorized_scope='{"objectiveExecutor":"COGNITIVE_MISSION_V1","effect":"NONE"}'::jsonb
               AND t.status='RECONCILING' AND t.lease_owner IS NULL AND t.lease_until IS NULL
               AND s.kind='TOOL' AND s.status='RECONCILING' AND s.lease_owner IS NULL AND s.lease_until IS NULL
               AND r.status='UNCERTAIN' AND r.amount_microusd=1
               AND a.status='UNCERTAIN' AND a.dispatch_started_at IS NOT NULL
               AND o.approval_id IS NULL AND o.provider_ref IS NULL AND a.provider_ref IS NULL
               AND o.params_hash ~ '^[a-f0-9]{64}$'
               AND EXISTS(SELECT 1 FROM plan_versions pv WHERE pv.user_id=t.user_id AND pv.task_id=t.id
                 AND pv.id=s.plan_version_id AND pv.version_no=t.active_plan_version)
               AND NOT EXISTS(SELECT 1 FROM tasks child WHERE child.user_id=t.user_id AND child.root_task_id=t.id
                 AND child.status IN ('RUNNING','RECONCILING','WAITING_EXTERNAL'))
          )
          SELECT (EXISTS(SELECT 1 FROM operations o WHERE o.user_id=$1 AND o.status IN ('DISPATCHING','UNCERTAIN')
              AND NOT EXISTS(SELECT 1 FROM isolated i WHERE i.operation_id=o.id))
            OR EXISTS(SELECT 1 FROM budget_reservations r WHERE r.user_id=$1 AND r.status IN ('HELD','UNCERTAIN')
              AND NOT EXISTS(SELECT 1 FROM isolated i WHERE i.reservation_id=r.id))
            OR EXISTS(SELECT 1 FROM operation_attempts a WHERE a.user_id=$1 AND a.status IN ('RESERVED','DISPATCHING','UNCERTAIN')
              AND NOT EXISTS(SELECT 1 FROM isolated i WHERE i.operation_id=a.operation_id AND i.reservation_id=a.reservation_id))
            OR EXISTS(SELECT 1 FROM tasks t WHERE t.user_id=$1 AND t.status='RECONCILING'
              AND NOT EXISTS(SELECT 1 FROM isolated i WHERE i.task_id=t.id))) AS blocked,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('reservationId',reservation_id,'operationId',operation_id)) FROM isolated),'[]'::jsonb) AS isolated
        `,[input.userId]);
        if(!brain||brain.owner!==null||pending?.blocked!==false||!Array.isArray(pending.isolated))throw Error("RECONCILIATION_REQUIRED");
        // Individually valid reservations may still double-count one bucket.
        // Require complete coverage and reject orphan balances/attempts.
        try{
          const expected=new Map<string,bigint>(),reservations=new Set<string>(),operations=new Set<string>();
          if(pending.isolated.length>1000)throw Error("RECONCILIATION_REQUIRED");
          for(const item of pending.isolated){
            if(reservations.has(item.reservationId)||operations.has(item.operationId))throw Error("RECONCILIATION_REQUIRED");
            reservations.add(item.reservationId);operations.add(item.operationId);
            const binding=await assertBoundBudgetBuckets(db,input.userId,item.reservationId,item.operationId,1);
            if(!binding.hasEdges||!binding.root||!binding.policy)throw Error("RECONCILIATION_REQUIRED");
            for(const id of binding.ids)expected.set(id,(expected.get(id)??0n)+1n);
          }
          const {rows}=await db.query<{id:string;reserved_microusd:string}>(
            "SELECT id,reserved_microusd::text FROM budget_buckets WHERE user_id=$1 AND (reserved_microusd<>0 OR id=ANY($2::uuid[])) FOR UPDATE",[input.userId,[...expected.keys()]]);
          if(rows.length!==expected.size||rows.some(row=>!expected.has(row.id)||BigInt(row.reserved_microusd)!==expected.get(row.id)))
            throw Error("RECONCILIATION_REQUIRED");
        }catch{throw Error("RECONCILIATION_REQUIRED");}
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
      const missionId=task.root_task_id??(task.kind==="MISSION"?op.task_id:null);
      const policy=missionId?await missionPolicy(db,input.userId,missionId,clock.now,this.limits.missionLimitMicrousd):null;
      if(missionId&&policy)specs.push({scope:"MISSION",key:missionId,limit:policy.limit});
      const bucketIds:string[]=[];
      const enforceLimits=this.limits.enforceLimits!==false;
      for(const spec of specs){
        await db.query("INSERT INTO budget_buckets(user_id,scope,bucket_key,limit_microusd,reserved_microusd,spent_microusd) VALUES($1,$2,$3,$4,0,0) ON CONFLICT(user_id,scope,bucket_key) DO NOTHING",[input.userId,spec.scope,spec.key,amount(spec.limit)]);
        const carry=spec.scope==="MISSION"?0:await carryForwardHeld(db,input.userId,spec.scope,spec.key);
        const {rows:[b]}=await db.query<{id:string}>("UPDATE budget_buckets SET reserved_microusd=reserved_microusd+$4,version=version+1 WHERE user_id=$1 AND scope=$2 AND bucket_key=$3 AND reserved_microusd::numeric+$4::bigint<=9007199254740991 AND (NOT $7::boolean OR spent_microusd::numeric+reserved_microusd+$4::bigint+$6::bigint<=LEAST(limit_microusd,$5)) RETURNING id",[input.userId,spec.scope,spec.key,input.quote,spec.limit,carry,enforceLimits]);
        if(!b)throw Error(enforceLimits?"INSUFFICIENT_BUDGET":"BUDGET_ACCOUNTING_RANGE");bucketIds.push(b.id);
      }
      const {rows:[r]}=await db.query<{id:string}>("INSERT INTO budget_reservations(user_id,operation_id,attempt_no,amount_microusd,pricing_version,status) VALUES($1,$2,$3,$4,$5,'HELD') RETURNING id",[input.userId,input.operationId,input.attemptNo,input.quote,input.pricingVersion]);
      if(!r)throw Error("RESERVATION_MISSING");
      for(const bucketId of bucketIds)await db.query("INSERT INTO reservation_buckets(reservation_id,bucket_id,amount_microusd) VALUES($1,$2,$3)",[r.id,bucketId,input.quote]);
      await db.query("INSERT INTO operation_attempts(user_id,operation_id,attempt_no,reservation_id,status,dispatch_authorized_epoch) VALUES($1,$2,$3,$4,'RESERVED',$5)",[input.userId,input.operationId,input.attemptNo,r.id,control.control_epoch]);
      await db.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at) VALUES($1,'SYSTEM','BUDGET_INTENT','RESERVATION',$2,$3::jsonb,clock_timestamp())",[input.userId,r.id,JSON.stringify({bucketIds,epoch:control.control_epoch,amount:input.quote,...(!enforceLimits?{enforceLimits:false}:{}),...(policy?{missionPolicy:policy}:{})})]);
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
      const binding=await assertBoundBudgetBuckets(db,userId,r.id,r.operation_id,amount(Number(r.amount_microusd)));
      for(const id of binding.ids){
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
