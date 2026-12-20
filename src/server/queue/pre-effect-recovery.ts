import type {AuthClient,AuthPool} from "../auth/identity.js";
import {appendConversationEvent,lockConversation} from "../chat/events.js";
import {dailyBucketKey,monthlyBucketKey,type BudgetLimits} from "../budget/ledger.js";
type Scope={userId:string;taskId:string;conversationId:string;stepId:string;operationId:string;worker:string;taskFence:number;stepFence:number};
async function tx<T>(pool:AuthPool,fn:(db:AuthClient)=>Promise<T>):Promise<T>{
  const db=await pool.connect();try{await db.query("BEGIN");const r=await fn(db);await db.query("COMMIT");return r;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
/** Lock order: control -> conversation -> task -> step -> operation.
 * No attempt, reservation or checkpoint may exist for the current step.
 * Earlier steps must already be confirmed and done. */
async function prepared(db:AuthClient,userId:string,taskId:string){
  const {rows:[r]}=await db.query<{step_id:string;operation_id:string;input_ref:string|null;step_status:string}>(`
    SELECT s.id AS step_id,o.id AS operation_id,s.input_ref,s.status AS step_status
    FROM tasks t JOIN plan_versions p ON p.user_id=t.user_id AND p.task_id=t.id AND p.version_no=t.active_plan_version
    JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=p.id
    JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id AND o.step_id=s.id
    WHERE t.user_id=$1 AND t.id=$2 AND s.status IN ('RUNNING','WAITING') AND o.status='PREPARED' AND o.tool_id='brain.generate'
      AND NOT EXISTS(SELECT 1 FROM operation_attempts a WHERE a.user_id=o.user_id AND a.operation_id=o.id)
      AND NOT EXISTS(SELECT 1 FROM budget_reservations b WHERE b.user_id=o.user_id AND b.operation_id=o.id)
      AND NOT EXISTS(SELECT 1 FROM checkpoints c WHERE c.user_id=s.user_id AND c.step_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM operations x WHERE x.user_id=t.user_id AND x.task_id=t.id AND x.id<>o.id AND x.status<>'CONFIRMED')
      AND NOT EXISTS(SELECT 1 FROM steps x WHERE x.user_id=t.user_id AND x.task_id=t.id AND x.id<>s.id AND x.status<>'DONE')
    FOR UPDATE OF s,o
  `,[userId,taskId]);return r;
}
export async function parkBudget(pool:AuthPool,c:Scope,quote:number){
  if(!Number.isSafeInteger(quote)||quote<=0)throw Error("INVALID_QUOTE");
  return tx(pool,async db=>{
    await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[c.userId]);
    if(!await lockConversation(db,c.userId,c.conversationId))return false;
    const {rows:[t]}=await db.query<{root_task_id:string|null;cancel_requested_at:Date|null}>("SELECT root_task_id,cancel_requested_at FROM tasks WHERE user_id=$1 AND id=$2 AND conversation_id=$3 AND status='RUNNING' AND lease_owner=$4 AND fence=$5 FOR UPDATE",[c.userId,c.taskId,c.conversationId,c.worker,c.taskFence]);
    if(!t)return false;
    const p=await prepared(db,c.userId,c.taskId);
    if(!p||p.step_id!==c.stepId||p.operation_id!==c.operationId||p.step_status!=="RUNNING")return false;
    const input=JSON.parse(p.input_ref??"{}") as object;
    const {rows:[step]}=await db.query("UPDATE steps SET status='WAITING',input_ref=$5,lease_owner=NULL,lease_until=NULL,fence=fence+1,version=version+1 WHERE user_id=$1 AND id=$2 AND lease_owner=$3 AND fence=$4 RETURNING id",[c.userId,c.stepId,c.worker,c.stepFence,JSON.stringify({...input,budgetQuoteMicrousd:quote})]);
    if(!step)throw Error("BUDGET_STEP_FENCE_LOST");
    const {rows:[next]}=await db.query<{version:number}>("UPDATE tasks SET status=$3,reason_code=$4,lease_owner=NULL,lease_until=NULL,fence=fence+1,version=version+1 WHERE user_id=$1 AND id=$2 RETURNING version",[c.userId,c.taskId,t.cancel_requested_at?"CANCELLED":"WAITING_BUDGET",t.cancel_requested_at?"CHAT_STOPPED_BEFORE_DISPATCH":"INSUFFICIENT_BUDGET"]);
    if(!next)throw Error("BUDGET_TASK_MISSING");
    if(t.root_task_id&&!t.cancel_requested_at)await db.query("UPDATE tasks SET status='WAITING_BUDGET',reason_code='MISSION_CHILD_INSUFFICIENT_BUDGET',version=version+1 WHERE user_id=$1 AND id=$2 AND status='QUEUED' AND cancel_requested_at IS NULL AND pause_requested_at IS NULL",[c.userId,t.root_task_id]);
    await appendConversationEvent(db,{userId:c.userId,conversationId:c.conversationId,eventType:t.cancel_requested_at?"TASK_RECOVERED":"TASK_WAITING_BUDGET",entityId:c.taskId,entityVersion:next.version});
    return true;
  });
}
/** Explicit recovery sweep. Requeue only when no external effect was ever
 * authorized and the current quote fits BOTH budget buckets. Reserve still
 * rechecks current limits/epoch before any actual dispatch. */
export async function budgetQuoteFits(db:AuthClient,userId:string,quote:number,limits:BudgetLimits,missionId:string|null){
  if(!Number.isSafeInteger(quote)||quote<=0)return false;
  if(limits.enforceLimits===false)return true;
      const {rows:[clock]}=await db.query<{now:Date}>("SELECT clock_timestamp() AS now");
      if(!clock)return false;
      const buckets:[string,string,number][]=[["DAILY",dailyBucketKey(clock.now.getTime()),limits.dailyLimitMicrousd],["MONTHLY",monthlyBucketKey(clock.now.getTime()),limits.monthlyLimitMicrousd]];
      if(missionId)buckets.push(["MISSION",missionId,limits.missionLimitMicrousd]);
      for(const [scope,key,limit] of buckets){
        const {rows:[b]}=await db.query<{remaining:string}>("SELECT (LEAST(limit_microusd,$4::bigint)-reserved_microusd-spent_microusd)::text AS remaining FROM budget_buckets WHERE user_id=$1 AND scope=$2 AND bucket_key=$3",[userId,scope,key,limit]);
        if(BigInt(b?.remaining??limit)<BigInt(quote))return false;
      }

  return true;
}
export async function resumePreEffect(pool:AuthPool,userId:string,taskId:string,limits:BudgetLimits){
  return tx(pool,async db=>{
    const {rows:[control]}=await db.query<{dispatch_enabled:boolean}>("SELECT dispatch_enabled FROM system_controls WHERE user_id=$1 FOR UPDATE",[userId]);
    if(!control?.dispatch_enabled)return false;
    const {rows:[scope]}=await db.query<{conversation_id:string}>("SELECT conversation_id FROM tasks WHERE user_id=$1 AND id=$2 AND kind='CHAT'",[userId,taskId]);
    if(!scope?.conversation_id||!await lockConversation(db,userId,scope.conversation_id))return false;
    const {rows:[t]}=await db.query<{status:string;root_task_id:string|null}>("SELECT status,root_task_id FROM tasks t WHERE user_id=$1 AND id=$2 AND conversation_id=$3 AND kind='CHAT' AND "+"(t.root_task_id IS NULL OR (t.parent_task_id=t.root_task_id AND EXISTS(\n  SELECT 1 FROM tasks parent JOIN steps ms ON ms.user_id=parent.user_id AND ms.task_id=parent.id\n  JOIN plan_versions pv ON pv.user_id=parent.user_id AND pv.task_id=parent.id AND pv.id=ms.plan_version_id AND pv.version_no=parent.active_plan_version\n  WHERE parent.user_id=t.user_id AND parent.id=t.root_task_id AND parent.kind='MISSION'\n    AND parent.authorized_scope='{\"objectiveExecutor\":\"COGNITIVE_MISSION_V1\",\"effect\":\"NONE\"}'::jsonb\n    AND (parent.status='QUEUED' OR (parent.status='WAITING_BUDGET' AND parent.reason_code='MISSION_CHILD_INSUFFICIENT_BUDGET' AND t.status='WAITING_BUDGET')) AND parent.pause_requested_at IS NULL AND parent.cancel_requested_at IS NULL\n    AND ms.status='RUNNING' AND t.authorized_scope=jsonb_build_object('kind','COGNITIVE_MISSION_STEP_V1','missionId',parent.id::text,'stepId',ms.id::text)\n    AND ms.input_ref::jsonb->>'childId'=t.id::text)))"+" AND pause_requested_at IS NULL AND cancel_requested_at IS NULL AND (status='WAITING_BUDGET' OR (status='RUNNING' AND lease_owner LIKE 'aion-chat-%' AND lease_until<=clock_timestamp())) FOR UPDATE",[userId,taskId,scope.conversation_id]);
    if(!t)return false;
    const p=await prepared(db,userId,taskId);if(!p)return false;
    if(t.status==="WAITING_BUDGET"){
      const value=JSON.parse(p.input_ref??"{}") as {budgetQuoteMicrousd?:number};
      const quote=value.budgetQuoteMicrousd;
      if(typeof quote!=="number"||!Number.isSafeInteger(quote)||quote<1)return false;
      if(!await budgetQuoteFits(db,userId,quote,limits,t.root_task_id))return false;
      if(t.root_task_id)await db.query("UPDATE tasks SET status='QUEUED',reason_code='MISSION_CHILD_BUDGET_RESUMED',version=version+1 WHERE user_id=$1 AND id=$2 AND status='WAITING_BUDGET' AND reason_code='MISSION_CHILD_INSUFFICIENT_BUDGET' AND cancel_requested_at IS NULL AND pause_requested_at IS NULL",[userId,t.root_task_id]);
    }
    await db.query("UPDATE steps SET status='READY',lease_owner=NULL,lease_until=NULL,fence=fence+1,version=version+1 WHERE user_id=$1 AND id=$2",[userId,p.step_id]);
    const {rows:[next]}=await db.query<{version:number}>("UPDATE tasks SET status='QUEUED',reason_code='PRE_EFFECT_RESUME',lease_owner=NULL,lease_until=NULL,fence=fence+1,version=version+1,available_at=clock_timestamp() WHERE user_id=$1 AND id=$2 RETURNING version",[userId,taskId]);
    if(!next)throw Error("RESUME_TASK_MISSING");
    await db.query("INSERT INTO outbox(user_id,event_type,aggregate_id,event_key,payload) VALUES($1,'CHAT_WAKE',$2,$3,$4::jsonb)",[userId,taskId,"CHAT_WAKE:"+taskId+":"+next.version,JSON.stringify({schemaVersion:1,taskId,expectedVersion:next.version})]);
    await appendConversationEvent(db,{userId,conversationId:scope.conversation_id,eventType:"TASK_RECOVERED",entityId:taskId,entityVersion:next.version});
    return true;
  });
}
