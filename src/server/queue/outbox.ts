import {chatReadySql} from "./plain-chat-lane.js";
import {releaseLockedHold} from "../budget/postgres-controls.js";
import type {AuthClient,AuthPool} from "../auth/identity.js";
import {appendConversationEvent,lockConversation} from "../chat/events.js";
export type Wake={schemaVersion:1;eventId:string;taskId:string;expectedVersion:number;environment:"test"|"staging"|"production"};
type Claim={id:string;userId:string;eventKey:string;claimUntil:string;deliveryCount:number;wake:Wake};
async function tx<T>(pool:AuthPool,fn:(db:AuthClient)=>Promise<T>):Promise<T>{
  const db=await pool.connect();try{await db.query("BEGIN");const result=await fn(db);await db.query("COMMIT");return result;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
/** Candidate publisher; transport receives only identity/version metadata.
 * Consumer must load actual state, not trust a wake as authorization.
 * Publication acknowledgement means delivery accepted, not task completed.
 */
export class ChatOutbox{
  constructor(private readonly pool:AuthPool,private readonly environment:Wake["environment"],private readonly projectChat=false,private readonly cognitiveMissions=false,private readonly checkReady=false,private readonly accountChatReady=true){}
  async claim(userId:string,selectedTaskId?:string,accountOnly=false):Promise<Claim|null>{
    return tx(this.pool,async db=>{
      const {rows:[row]}=await db.query<{id:string;event_key:string;aggregate_id:string;version:number;claim_until:string;delivery_count:number}>(`
        WITH recent_chat_steps AS (
          SELECT p.version_no FROM steps s JOIN plan_versions p ON p.id=s.plan_version_id AND p.user_id=s.user_id AND p.task_id=s.task_id
          JOIN tasks t ON t.id=s.task_id AND t.user_id=s.user_id AND t.kind='CHAT'
          WHERE s.user_id=$1 AND s.kind='COGNITIVE' ORDER BY s.created_at DESC,s.id DESC LIMIT 3
        ), turn_policy AS (
          SELECT count(*)=3 AND coalesce(bool_and(version_no=1),false) AS continuation_turn FROM recent_chat_steps
        ), candidate AS (
          SELECT o.id,t.version FROM outbox o JOIN tasks t ON t.user_id=o.user_id AND t.id=o.aggregate_id
          WHERE o.user_id=$1 AND o.event_type IN ('CHAT_ACCEPTED','CHAT_WAKE')
            AND o.published_at IS NULL AND o.available_at<=clock_timestamp()
            AND (o.claimed_until IS NULL OR o.claimed_until<=clock_timestamp())
            AND t.kind='CHAT' AND t.status='QUEUED' AND t.available_at<=clock_timestamp()
            AND (t.root_task_id IS NULL OR $3::boolean) AND (t.root_task_id IS NULL OR (t.parent_task_id=t.root_task_id AND EXISTS(
  SELECT 1 FROM tasks parent JOIN steps ms ON ms.user_id=parent.user_id AND ms.task_id=parent.id
  JOIN plan_versions pv ON pv.user_id=parent.user_id AND pv.task_id=parent.id AND pv.id=ms.plan_version_id AND pv.version_no=parent.active_plan_version
  WHERE parent.user_id=t.user_id AND parent.id=t.root_task_id AND parent.kind='MISSION'
    AND parent.authorized_scope='{"objectiveExecutor":"COGNITIVE_MISSION_V1","effect":"NONE"}'::jsonb
    AND parent.status='QUEUED' AND parent.pause_requested_at IS NULL AND parent.cancel_requested_at IS NULL
    AND ms.status='RUNNING' AND t.authorized_scope=jsonb_build_object('kind','COGNITIVE_MISSION_STEP_V1','missionId',parent.id::text,'stepId',ms.id::text)
    AND ms.input_ref::jsonb->>'childId'=t.id::text)))
            AND (t.project_id IS NULL OR ($2::boolean AND t.authorized_scope=jsonb_build_object('kind','AION_PROJECT_CHAT_V1','projectId',t.project_id::text)
              AND EXISTS(SELECT 1 FROM projects p WHERE p.user_id=t.user_id AND p.id=t.project_id AND p.status='ACTIVE'))
              OR ($2::boolean AND $3::boolean AND t.root_task_id IS NOT NULL AND EXISTS(
  SELECT 1 FROM tasks parent WHERE parent.user_id=t.user_id AND parent.id=t.root_task_id AND parent.kind='MISSION'
    AND parent.project_id IS NOT DISTINCT FROM t.project_id
    AND parent.authorized_scope='{"objectiveExecutor":"COGNITIVE_MISSION_V1","effect":"NONE"}'::jsonb
    AND EXISTS(SELECT 1 FROM projects p WHERE p.user_id=t.user_id AND p.id=t.project_id AND p.status='ACTIVE'))))
            AND t.version=CASE WHEN o.event_type='CHAT_ACCEPTED' THEN 1 ELSE (o.payload->>'expectedVersion')::int END
            AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
            ${this.checkReady?`AND ${chatReadySql}`:""}
            ${accountOnly?"AND t.root_task_id IS NULL AND t.project_id IS NULL":""}
            ${this.accountChatReady?"":"AND (t.root_task_id IS NOT NULL OR t.project_id IS NOT NULL)"}
            ${selectedTaskId===undefined?"":"AND t.id=$4"}
          ORDER BY CASE
             WHEN t.deadline_at<=clock_timestamp()+interval '5 seconds' THEN 0
             WHEN (SELECT continuation_turn FROM turn_policy) AND o.event_type='CHAT_WAKE'
               AND o.available_at<=clock_timestamp()-interval '60 seconds' THEN 1
             WHEN o.event_type='CHAT_ACCEPTED' THEN 2 ELSE 3 END,
            t.priority,t.deadline_at NULLS LAST,t.created_at,o.created_at,o.id
          LIMIT 1 FOR UPDATE OF o SKIP LOCKED
        )
        UPDATE outbox o SET claimed_until=clock_timestamp()+interval '30 seconds',delivery_count=delivery_count+1
        FROM candidate c WHERE o.id=c.id
        RETURNING o.id,o.event_key,o.aggregate_id,c.version,o.delivery_count,o.claimed_until::text AS claim_until
      `,selectedTaskId===undefined?[userId,this.projectChat,this.cognitiveMissions]:[userId,this.projectChat,this.cognitiveMissions,selectedTaskId]);
      if(!row)return null;
      return {id:row.id,userId,eventKey:row.event_key,claimUntil:row.claim_until,deliveryCount:row.delivery_count,
        wake:{schemaVersion:1,eventId:row.id,taskId:row.aggregate_id,expectedVersion:row.version,environment:this.environment}};
    });
  }
  async acknowledge(claim:Claim):Promise<boolean>{
    const {rows}=await this.pool.query(`
      UPDATE outbox SET published_at=clock_timestamp(),claimed_until=NULL,last_error=NULL
      WHERE id=$1 AND user_id=$2 AND event_key=$3 AND claimed_until=$4::timestamptz
      AND claimed_until>clock_timestamp() AND published_at IS NULL RETURNING id
    `,[claim.id,claim.userId,claim.eventKey,claim.claimUntil]);
    return rows.length===1;
  }
  async publishOne(userId:string,send:(wake:Wake)=>Promise<{accepted:boolean}>,selectedTaskId?:string,probe?:(wake:Wake)=>Promise<unknown>,accountOnly=false){
    const claim=await this.claim(userId,selectedTaskId,accountOnly);if(!claim)return "EMPTY" as const;
    try{
      const result=await send(claim.wake);
      if(!result.accepted)throw Error("WAKE_NOT_ACCEPTED");
      return await this.acknowledge(claim)?"PUBLISHED" as const:"REDELIVERY_POSSIBLE" as const;
    }catch{
      // Do not assume delivery failed; replay uses the original event identity.
      await this.pool.query("UPDATE outbox SET last_error='DELIVERY_UNCERTAIN' WHERE id=$1 AND user_id=$2 AND claimed_until=$3::timestamptz AND published_at IS NULL",[claim.id,userId,claim.claimUntil]);
      return "REDELIVERY_POSSIBLE" as const;
    }finally{
      // At most one delayed probe for an outbox row. Failed scheduling falls
      // back to the periodic sweeper; no second payment or model call here.
      if(probe&&claim.deliveryCount===1)try{await probe(claim.wake);}catch{/* durable outbox remains */}
    }
  }
}
/** An expired hosted chat lease is recoverable only when no operation has
 * reached the execution protocol. Proven pre-dispatch holds are released
 * and blocked. Uncertain effects remain in reconciliation.
 * Internal fixture workers are deliberately excluded.
 */
export async function recoverExpiredChat(pool:AuthPool,userId:string,taskId:string){
  return tx(pool,async db=>{
    // Match the dispatch lock order. Never race a transition into DISPATCHING.
    const control=await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[userId]);
    const {rows:[scope]}=await db.query<{conversation_id:string}>("SELECT conversation_id FROM tasks WHERE user_id=$1 AND id=$2 AND kind='CHAT'",[userId,taskId]);
    if(!scope?.conversation_id||!await lockConversation(db,userId,scope.conversation_id))return "STALE" as const;
    const {rows:[task]}=await db.query<{version:number;cancel_requested_at:Date|null}>(`
      SELECT version,cancel_requested_at FROM tasks WHERE user_id=$1 AND id=$2 AND kind='CHAT' AND conversation_id=$3
      AND status='RUNNING' AND lease_owner LIKE 'aion-chat-%' AND lease_until<=clock_timestamp() FOR UPDATE
    `,[userId,taskId,scope.conversation_id]);
    if(!task)return "STALE" as const;
    const {rows:[evidence]}=await db.query<{has_operations:boolean}>("SELECT EXISTS(SELECT 1 FROM operations WHERE user_id=$1 AND task_id=$2) AS has_operations",[userId,taskId]);
    // Automatic release is restricted to the first local chat turn with one
    // matching attempt, no checkpoint, and no possible external dispatch.
    const hold=control.rows.length && evidence?.has_operations ? (await db.query<{id:string}>(`
      SELECT r.id FROM operations o
      JOIN steps s ON s.user_id=o.user_id AND s.id=o.step_id AND s.task_id=o.task_id
      JOIN budget_reservations r ON r.user_id=o.user_id AND r.operation_id=o.id
      JOIN operation_attempts a ON a.user_id=o.user_id AND a.operation_id=o.id AND a.reservation_id=r.id
      WHERE o.user_id=$1 AND o.task_id=$2 AND o.tool_id='brain.generate' AND o.status='PREPARED'
        AND s.status='RUNNING' AND r.status='HELD' AND a.status='RESERVED' AND a.dispatch_started_at IS NULL
        AND a.attempt_no=1 AND r.attempt_no=1
        AND NOT EXISTS (SELECT 1 FROM operations other WHERE other.task_id=o.task_id AND other.id<>o.id)
        AND NOT EXISTS (SELECT 1 FROM operation_attempts other WHERE other.operation_id=o.id AND other.id<>a.id)
        AND NOT EXISTS (SELECT 1 FROM budget_reservations other WHERE other.operation_id=o.id AND other.id<>r.id)
        AND NOT EXISTS (SELECT 1 FROM checkpoints cp WHERE cp.task_id=o.task_id)
      FOR UPDATE OF s,o,r,a`,[userId,taskId])).rows[0] : undefined;
    if(hold) await releaseLockedHold(db,userId,hold.id);
    const stopped=Boolean(task.cancel_requested_at)&&(!!hold||evidence?.has_operations===false);
    const next=stopped?"CANCELLED":hold?"BLOCKED":evidence?.has_operations===false?"QUEUED":"RECONCILING";
    const {rows:[updated]}=await db.query<{version:number;cancel_requested_at:Date|null;pause_requested_at:Date|null}>(`
      UPDATE tasks SET status=$3::varchar,reason_code=$4,lease_owner=NULL,lease_until=NULL,fence=fence+1,
        version=version+1,updated_at=clock_timestamp()
      WHERE user_id=$1 AND id=$2 RETURNING version,cancel_requested_at,pause_requested_at
    `,[userId,taskId,next,stopped?"CHAT_STOPPED_BEFORE_DISPATCH":hold?"PRE_DISPATCH_HOLD_RELEASED":next==="QUEUED"?"LEASE_EXPIRED_NO_OPERATION":"EFFECT_RECONCILIATION_REQUIRED"]);
    if(!updated)throw Error("RECOVERY_LOST_TASK");
    await db.query("UPDATE steps SET status=$3::varchar,lease_owner=NULL,lease_until=NULL,fence=fence+1,version=version+1 WHERE user_id=$1 AND task_id=$2 AND status='RUNNING'",[userId,taskId,stopped||hold?"WAITING":next==="QUEUED"?"READY":"RECONCILING"]);
    if(next==="QUEUED"&&!updated.cancel_requested_at&&!updated.pause_requested_at){
      const key="CHAT_WAKE:"+taskId+":"+updated.version;
      await db.query("INSERT INTO outbox(user_id,event_type,aggregate_id,event_key,payload) VALUES($1,'CHAT_WAKE',$2,$3,$4::jsonb) ON CONFLICT(event_key) DO NOTHING",[userId,taskId,key,JSON.stringify({schemaVersion:1,taskId,expectedVersion:updated.version})]);
    }
    await appendConversationEvent(db,{userId,conversationId:scope.conversation_id,eventType:stopped?"TASK_RECOVERED":hold?"TASK_BLOCKED":next==="QUEUED"?"TASK_RECOVERED":"TASK_RECONCILING",entityId:taskId,entityVersion:updated.version});
    await db.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at) VALUES($1,'SYSTEM','CHAT_LEASE_RECOVERY','TASK',$2,$3::jsonb,clock_timestamp())",[userId,taskId,JSON.stringify({status:next,version:updated.version})]);
    return next;
  });
}

