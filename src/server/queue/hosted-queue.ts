import {cognitiveMissionEnabled} from "../missions/cognitive-mission.js";
import {hostedRecoveryEnabled,makeNativeMissionToolSender,nativeChatTransportReady,nativeMissionToolEvent} from "./native-chat-transport.js";
import {acceptsLegacyChatWake} from "./chat-wake-routing.js";
import {chatReadySql,brainLockSql,legacyBrainLockSql} from "./plain-chat-lane.js";
import {netlifyIndependentJournal} from "../journal/blob-journal.js";
import {settleHeldChatReceiptOnly} from "./chat-receipt-only.js";
import {awlTransportOperational} from "./platform-executor-config.js";
import {queueFailure,recoveryWindow} from "./recovery-window.js";
import {AsyncWorkloadsClient} from "@netlify/async-workloads";
import {executeMissionTool,recoverMissionTool,missionToolWake,missionToolsEnabled,resumeMissionToolBudget} from "../missions/mission-tool-runtime.js";
import type {AuthPool} from "../auth/identity.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";
import {getRuntime,type Runtime} from "../http/runtime.js";
import {composePlatformExecutor,platformExecutorEnabled,paidExecutionEnabled,ownerChatPilotEnabled,hostedChatEnabled} from "./platform-executor.js";
import {recoverExpiredChat,type Wake} from "./outbox.js";
import {resumePreEffect} from "./pre-effect-recovery.js";
import {wakeSchema} from "./chat-executor.js";
import {dispatchCoreTurn,dispatchCoreWakeWithFollowUp,sharedCoreDispatchEnabled} from "./core-dispatch.js";
import {missionSweepEnabled} from "./shared-queue-config.js";

/** Re-open only the same version of a queued event after its transport
 * acknowledgement has aged out. A duplicate delivered event remains fenced. */
export async function redriveLostWakes(pool:Pick<AuthPool,"query">,userId:string,accountChatOnly=false){
  const {rows}=await pool.query(`
    WITH due AS (
      SELECT o.id FROM outbox o JOIN tasks t ON t.user_id=o.user_id AND t.id=o.aggregate_id
      WHERE o.user_id=$1 AND o.event_type IN ('CHAT_ACCEPTED','CHAT_WAKE')
        AND t.kind='CHAT' AND t.status='QUEUED' AND t.available_at<=clock_timestamp()
        AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
        AND (NOT $2::boolean OR (t.project_id IS NULL AND t.root_task_id IS NULL))
        AND t.version=CASE WHEN o.event_type='CHAT_ACCEPTED' THEN 1 ELSE (o.payload->>'expectedVersion')::int END
        AND o.published_at<=clock_timestamp()-interval '3 minutes'
        AND (o.claimed_until IS NULL OR o.claimed_until<=clock_timestamp())
      ORDER BY o.published_at,o.id LIMIT 16 FOR UPDATE OF o SKIP LOCKED
    )
    UPDATE outbox o SET published_at=NULL,claimed_until=NULL,last_error='WAKE_REDRIVE'
    FROM due WHERE o.user_id=$1 AND o.id=due.id RETURNING o.id
  `,[userId,accountChatOnly]);
  return rows.length;
}
async function redriveProbedWake(pool:AuthPool,ownerId:string,wake:Wake,pilot:boolean){
  const {rows}=await pool.query(`
    UPDATE outbox o SET published_at=NULL,claimed_until=NULL,last_error='WAKE_PROBE_REDRIVE'
    FROM tasks t WHERE o.user_id=$1 AND o.id=$2 AND o.aggregate_id=$3
      AND t.id=o.aggregate_id AND t.user_id=o.user_id AND t.version=$4 AND t.kind='CHAT'
      AND t.status='QUEUED' AND t.available_at<=clock_timestamp()
      AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
      AND (NOT $5::boolean OR (t.project_id IS NULL AND t.root_task_id IS NULL))
      AND o.event_type IN ('CHAT_ACCEPTED','CHAT_WAKE')
      AND o.available_at<=clock_timestamp() AND o.delivery_count=1
      AND t.version=CASE WHEN o.event_type='CHAT_ACCEPTED' THEN 1 ELSE (o.payload->>'expectedVersion')::int END
      AND o.last_error IS DISTINCT FROM 'WAKE_PROBE_REDRIVE'
      AND (o.claimed_until IS NULL OR o.claimed_until<=clock_timestamp())
      AND (o.published_at IS NULL OR o.published_at<=clock_timestamp()-interval '3 minutes')
    RETURNING o.id
  `,[ownerId,wake.eventId,wake.taskId,wake.expectedVersion,pilot]);
  return rows.length===1;
}
async function resolve(rt:Runtime,env:Record<string,string|undefined>,host:"native"|"awl"="awl"){
  if(!rt.authPool||!rt.config.ownerGoogleSub)return null;
  const {rows:[owner]}=await rt.authPool.query<{id:string}>(
    "SELECT id FROM users WHERE google_issuer=$1 AND google_sub=$2 AND status='ACTIVE'",[GOOGLE_ISSUER,rt.config.ownerGoogleSub]);
  if(!owner)return null;
  const services=await composePlatformExecutor(rt,owner.id,env,host);
  return services?{...services,pool:rt.authPool,ownerId:owner.id,limits:rt.config.budget}:null;
}
/** Fast-path for one already-authorized chat whose last worker staged a
 * result. Recovery writes only the existing receipt/projection, never calls
 * the model or retries an uncertain effect. The real dispatcher rechecks its
 * gates afterward. Never unlock an owner held by an unproven operation. */
async function recoverBlockingChat(services:NonNullable<Awaited<ReturnType<typeof composePlatformExecutor>>>,
  pool:AuthPool,ownerId:string,pilot:boolean,window?:ReturnType<typeof recoveryWindow>){
  type GateState={dispatch_enabled:boolean;gate:string;recoverable_task_id:string|null;lock_name:string|null};
  const sql=`
    SELECT c.dispatch_enabled,
      CASE WHEN l.lock_name IS NULL THEN 'LOCK_NOT_INITIALIZED'
           WHEN l.owner IS NOT NULL AND held.status IN ('RUNNING','RECONCILING') AND
             COALESCE(held.lease_until>clock_timestamp(),false) THEN 'WORKER_LEASE_ACTIVE'
           WHEN l.owner IS NOT NULL AND ready.id IS NOT NULL THEN 'STAGED_RECEIPT_RECOVERY'
           WHEN l.owner IS NOT NULL THEN 'RECEIPT_REVIEW_REQUIRED'
           ELSE 'UNLOCKED' END AS gate,
      ready.id AS recoverable_task_id,l.lock_name
    FROM system_controls c LEFT JOIN LATERAL (
      SELECT l.* FROM execution_locks l
      LEFT JOIN operations op ON op.user_id=c.user_id AND op.id::text=l.owner
      LEFT JOIN tasks t ON t.user_id=op.user_id AND t.id=op.task_id
      WHERE l.lock_name='brain' OR (l.owner IS NOT NULL AND l.lock_name IN ((${brainLockSql()}),(${legacyBrainLockSql()})) AND l.lock_name<>'brain')
      ORDER BY CASE WHEN l.owner IS NOT NULL AND l.lock_name<>'brain' THEN 0 ELSE 1 END, l.updated_at,l.lock_name LIMIT 1
    ) l ON true
    LEFT JOIN operations o ON o.user_id=c.user_id AND o.id=CASE WHEN l.owner ~* $3::text
      THEN l.owner::uuid END
    LEFT JOIN tasks held ON held.user_id=o.user_id AND held.id=o.task_id
    LEFT JOIN LATERAL (
      SELECT t.id FROM tasks t
      JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.id=o.step_id
      JOIN plan_versions p ON p.user_id=t.user_id AND p.task_id=t.id AND p.id=s.plan_version_id
        AND p.version_no=t.active_plan_version
      JOIN checkpoints cp ON cp.user_id=t.user_id AND cp.task_id=t.id AND cp.step_id=s.id
        AND cp.plan_version_id=p.id AND cp.checkpoint_no=1
      WHERE t.user_id=c.user_id AND t.id=o.task_id AND t.kind='CHAT'
        AND (NOT $2::boolean OR (t.root_task_id IS NULL AND t.project_id IS NULL))
        AND t.status IN ('RUNNING','RECONCILING') AND s.status IN ('RUNNING','RECONCILING')
        AND (t.lease_until IS NULL OR t.lease_until<=clock_timestamp())
        AND t.pause_requested_at IS NULL
        AND o.tool_id='brain.generate' AND o.status IN ('DISPATCHING','UNCERTAIN')
      LIMIT 1
    ) ready ON true
    WHERE c.user_id=$1
  `;
  const params=[ownerId,pilot,"^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$"];
  const {rows:[state]}=await (window?window.query<GateState>(pool,sql,params):pool.query<GateState>(sql,params));
  if(!state?.dispatch_enabled){console.info("aion.chat.dispatch.gate","DISPATCH_PAUSED");return "DISPATCH_PAUSED" as const;}
  if(state.gate==="UNLOCKED")return "LOCK_FREE" as const;
  console.info("aion.chat.dispatch.gate",state.gate);
  if(!state.recoverable_task_id&&state.gate==="RECEIPT_REVIEW_REQUIRED"&&(!window||window.hasTime())){
    try{
      if(await settleHeldChatReceiptOnly(pool,netlifyIndependentJournal(),ownerId,state.lock_name??"brain"))
        return "COST_RECEIPT_PROCESSED" as const;
    }catch(error){console.warn("aion.chat.dispatch.receipt_only",queueFailure(error));}
  }
  if(!state.recoverable_task_id)return state.gate==="WORKER_LEASE_ACTIVE"?"WORKER_LEASE_ACTIVE" as const:
    state.gate==="LOCK_NOT_INITIALIZED"?"LOCK_NOT_INITIALIZED" as const:"RECEIPT_REVIEW_REQUIRED" as const;
  if(window&&!window.hasTime())throw Error("WINDOW_ELAPSED");
  try{
    const result=await services.executor.recover(state.recoverable_task_id);
    console.info("aion.chat.dispatch.recovery",result);
    return result==="RECONCILING"?"RECEIPT_REVIEW_REQUIRED" as const:"RECEIPT_PROCESSED" as const;
  }catch(error){console.warn("aion.chat.dispatch.recovery",queueFailure(error));return "RECOVERY_ERROR" as const;}
}

/** Owner-triggered reconciliation of the current lock holder only. No wake is
 * published here; accepted chat still uses the normal scheduler. */
export async function recoverHeldChatReceipt(rt:Runtime,ownerId:string,env:Record<string,string|undefined>=process.env){
  const pilot=ownerChatPilotEnabled(env)&&!paidExecutionEnabled(env);
  if(!platformExecutorEnabled(env)&&!pilot)return "DISABLED" as const;
  const s=await resolve(rt,env);
  if(!s||s.ownerId!==ownerId)return "DISABLED" as const;
  return recoverBlockingChat(s,s.pool,ownerId,pilot,recoveryWindow());
}
/** Called after committed admission or from an explicit maintenance wake.
 * No idle polling, no provider call; a lost publication remains in SQL. */
async function publishChatWake(rt:Runtime,ownerId:string,env:Record<string,string|undefined>,taskId?:string,accountOnly=false){
  if(!hostedChatEnabled(env))return "DISABLED";
  const services=await composePlatformExecutor(rt,ownerId,env);
  if(!services||!rt.authPool)return "DISABLED";
  const {rows:[state]}=await rt.authPool.query<{gate:string}>(`
    SELECT CASE WHEN NOT c.dispatch_enabled THEN 'DISPATCH_PAUSED'
      WHEN l.lock_name IS NULL THEN 'LOCK_NOT_INITIALIZED'
      WHEN EXISTS(SELECT 1 FROM tasks t WHERE t.user_id=c.user_id AND t.kind='CHAT'
        AND t.status='RUNNING' AND t.lease_until>clock_timestamp()) THEN 'WORKER_LEASE_ACTIVE'
      WHEN l.owner IS NOT NULL THEN 'BRAIN_LOCK_HELD'
      ELSE 'UNLOCKED' END AS gate
    FROM system_controls c LEFT JOIN execution_locks l ON l.lock_name='brain'
    WHERE c.user_id=$1
  `,[ownerId]);
  const gate=state?.gate??"CONTROL_NOT_INITIALIZED";
  if(gate!=="UNLOCKED"){
    // The legacy lane may be busy. An eligible plain turn can still use its
    // own held operation; the outbox and consumer recheck exact eligibility.
    const {rows:[ready]}=await rt.authPool.query(`
      SELECT 1 FROM tasks t JOIN outbox o ON o.user_id=t.user_id AND o.aggregate_id=t.id
      JOIN system_controls c ON c.user_id=t.user_id AND c.dispatch_enabled
      WHERE t.user_id=$1 AND ($2::uuid IS NULL OR t.id=$2) AND t.kind='CHAT' AND t.status='QUEUED'
        AND (NOT $3::boolean OR (t.root_task_id IS NULL AND t.project_id IS NULL))
        AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL AND t.available_at<=clock_timestamp()
        AND o.event_type IN ('CHAT_ACCEPTED','CHAT_WAKE') AND o.published_at IS NULL
        AND o.available_at<=clock_timestamp() AND t.version::text=CASE WHEN o.event_type='CHAT_ACCEPTED' THEN '1' ELSE o.payload->>'expectedVersion' END
        AND ${chatReadySql} LIMIT 1`,[ownerId,taskId??null,accountOnly]);
    if(ready)return services.outbox.publishOne(ownerId,services.send,taskId,services.probe,accountOnly);
    console.info("aion.chat.wake.deferred",gate);
    return "DEFERRED";
  }
  return services.outbox.publishOne(ownerId,services.send,taskId,services.probe,accountOnly);
}
function nativeMissionDispatchReady(appEnv:string,env:Record<string,string|undefined>){
  return nativeChatTransportReady(env)&&sharedCoreDispatchEnabled(appEnv,env)&&missionSweepEnabled(appEnv,env);
}
async function publishToolWake(rt:Runtime,user:string,env:Record<string,string|undefined>,task:string){
  if(!missionToolsEnabled(env)||!paidExecutionEnabled(env)||!rt.authPool)return "DISABLED" as const;
  const native=nativeMissionDispatchReady(rt.config.appEnv,env);
  const awlKey=awlTransportOperational(env)?env.AWL_API_KEY:undefined;
  if(!native&&!awlKey)return "DISABLED" as const;
  const {rows:[row]}=await rt.authPool.query<{step_id:string;operation_id:string}>(`SELECT s.id AS step_id,s.input_ref::jsonb->'prepared'->>'operationId' AS operation_id FROM tasks t JOIN plan_versions p ON p.user_id=t.user_id AND p.task_id=t.id AND p.version_no=t.active_plan_version JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=p.id WHERE t.user_id=$1 AND t.id=$2 AND t.kind='MISSION' AND t.status='QUEUED' AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL AND s.kind='TOOL' AND s.status='WAITING' AND s.input_ref::jsonb ? 'prepared' LIMIT 1`,[user,task]);
  if(!row)return "EMPTY" as const;
  const data=missionToolWake.parse({schemaVersion:1,taskId:task,stepId:row.step_id,operationId:row.operation_id});
  if(native){
    // 202 acknowledges scheduling only. Never fall through to AWL if the
    // request may have arrived: recovery uses the same durable operation.
    try{
      const sent=await makeNativeMissionToolSender(rt.config.appOrigin,env)(data);
      return sent.accepted?"PUBLISHED" as const:"REDELIVERY_POSSIBLE" as const;
    }catch{return "REDELIVERY_POSSIBLE" as const;}
  }
  if(!awlKey)return "DISABLED" as const;
  const client=new AsyncWorkloadsClient({baseUrl:rt.config.appOrigin,apiKey:awlKey});
  const sent=await client.send(nativeMissionToolEvent,{data});
  return sent.sendStatus==="succeeded"?"PUBLISHED" as const:"REDELIVERY_POSSIBLE" as const;
}
export async function publishHostedQueue(rt:Runtime,ownerId:string,env:Record<string,string|undefined>=process.env,freshPersonal=false){
  const pilot=ownerChatPilotEnabled(env)&&!paidExecutionEnabled(env);
  const shared=sharedCoreDispatchEnabled(rt.config.appEnv,env);
  if(pilot||!shared){
    // Try the ordinary ordered publisher first, not the just-created task.
    // Never send again here if the first publication might have reached Netlify.
    if(freshPersonal&&!shared&&nativeChatTransportReady(env)){
      const first=await publishChatWake(rt,ownerId,env);
      if(first==="PUBLISHED"||first==="REDELIVERY_POSSIBLE"||first==="DISABLED")return first;
    }
    if(hostedRecoveryEnabled(env)&&hostedChatEnabled(env)){
      const owner=await resolve(rt,env);
      if(owner?.ownerId===ownerId)await recoverBlockingChat(owner,owner.pool,ownerId,pilot)
        .catch(error=>console.warn("aion.chat.dispatch.gate_probe",queueFailure(error)));
    }
    return publishChatWake(rt,ownerId,env);
  }
  const owner=await resolve(rt,env);
  if(!owner||owner.ownerId!==ownerId||!paidExecutionEnabled(env))return "DISABLED";
  if(hostedRecoveryEnabled(env))await recoverBlockingChat(owner,owner.pool,ownerId,false)
    .catch(error=>console.warn("aion.chat.dispatch.gate_probe",queueFailure(error)));
  return dispatchCoreWakeWithFollowUp(()=>dispatchCoreTurn({pool:owner.pool,ownerSub:rt.config.ownerGoogleSub!,env,
    publishChat:id=>publishChatWake(rt,ownerId,env,id),publishMissionTool:id=>publishToolWake(rt,ownerId,env,id)}));
}
export async function runHostedCoreTurn(rt:Runtime,env:Record<string,string|undefined>=process.env){
  if(!sharedCoreDispatchEnabled(rt.config.appEnv,env)||!rt.authPool||!rt.config.ownerGoogleSub)return null;
  let compositionFailed=false;
  const svc=hostedRecoveryEnabled(env)&&paidExecutionEnabled(env)?await resolve(rt,env).catch(error=>{
    compositionFailed=true;console.warn("aion.core.composition",queueFailure(error));return null;
  }):null;
  const result=await dispatchCoreTurn({pool:rt.authPool,ownerSub:rt.config.ownerGoogleSub,env,
    ...(svc?{publishChat:(id:string)=>publishChatWake(rt,svc.ownerId,env,id),publishMissionTool:(id:string)=>publishToolWake(rt,svc.ownerId,env,id)}:{})});
  // A failed paid adapter must not starve the independent zero-cost lanes,
  // but the scheduler must still record the partial failure.
  return compositionFailed?{...result,failed:result.failed+1}:result;
}
type Services=NonNullable<Awaited<ReturnType<typeof resolve>>>;
type RecoveryServices=Pick<Services,"pool"|"ownerId"|"limits">&{executor:Pick<Services["executor"],"recover">};
const recoveryDefaults={resume:resumePreEffect,expire:recoverExpiredChat,redrive:redriveLostWakes};
export async function sweepHostedQueue(s:RecoveryServices,{resume,expire,redrive}=recoveryDefaults,accountChatOnly=false,window=recoveryWindow()){
  const failures:Record<string,number>={};
  const counts={attempted:0,failed:0,failures};
  const fail=(error?:unknown)=>{counts.failed++;const key=error===undefined?"WINDOW_ELAPSED":queueFailure(error);failures[key]=(failures[key]??0)+1;};
  const hasTime=window.hasTime;
  // Rotate recovery candidates independently of result. A pending receipt or
  // an unaffordable step cannot permanently pin the head of a small batch.
  async function processBatch(predicate:string,visit:(id:string)=>Promise<unknown>){
    if(!hasTime()){fail();return;}
    let rows:{id:string}[];
    try{({rows}=await window.query<{id:string}>(s.pool,`
      WITH due AS (
        SELECT t.id FROM tasks t WHERE t.user_id=$1 AND t.kind='CHAT'
          AND (NOT $2::boolean OR (t.project_id IS NULL AND t.root_task_id IS NULL))
          AND (t.last_served_at IS NULL OR t.last_served_at<=clock_timestamp()-interval '30 seconds')
          AND (${predicate})
        ORDER BY t.last_served_at NULLS FIRST,t.created_at,t.id
        LIMIT 4 FOR UPDATE OF t SKIP LOCKED
      )
      UPDATE tasks t SET last_served_at=clock_timestamp()
      FROM due WHERE t.user_id=$1 AND t.id=due.id RETURNING t.id
    `,[s.ownerId,accountChatOnly]));}
    catch(error){fail(error);return;}
    for(const {id} of rows){
      if(!hasTime()){fail();break;}
      counts.attempted++;
      try{await visit(id);}catch(error){fail(error);}
    }
  }
  await processBatch("t.status='RUNNING' AND t.lease_owner LIKE 'aion-chat-%' AND t.lease_until<=clock_timestamp()",async id=>{
    if(!await resume(s.pool,s.ownerId,id,s.limits)){
      if(hasTime())await expire(s.pool,s.ownerId,id);else fail();
    }
  });
  await processBatch("t.status='WAITING_BUDGET' AND t.pause_requested_at IS NULL AND t.cancel_requested_at IS NULL",
    id=>resume(s.pool,s.ownerId,id,s.limits));
  await processBatch("t.status='RECONCILING' AND EXISTS(SELECT 1 FROM checkpoints c WHERE c.user_id=t.user_id AND c.task_id=t.id)",
    id=>s.executor.recover(id));
  if(hasTime()){try{await redrive({query:<T>(sql:string,params:unknown[]=[])=>window.query<T>(s.pool,sql,params)},s.ownerId,accountChatOnly);}catch(error){fail(error);}}
  else fail();
  return counts;
}
/** Scheduled maintenance shares the same SQL outbox, claims, receipt recovery
 * and publisher as the SDK recovery event. It never calls the model itself. */
export async function recoverHostedChat(rt:Runtime,env:Record<string,string|undefined>=process.env,publish=true,accountOnly=false){
  const pilot=ownerChatPilotEnabled(env)&&!paidExecutionEnabled(env);
  if(!platformExecutorEnabled(env)&&!pilot)return "DISABLED";
  const s=await resolve(rt,env);
  if(!s)return "DISABLED";
  const window=recoveryWindow();
  // Resolve the exact brain-lock holder first, even when no new messages
  // arrive. The bounded sweep alone may overlook a staged RUNNING task with
  // a cleared lease. Recovery never sends the model request again.
  if(hostedRecoveryEnabled(env)){
    await recoverBlockingChat(s,s.pool,s.ownerId,pilot||accountOnly,window)
      .catch(error=>console.warn("aion.chat.dispatch.gate_probe",queueFailure(error)));
  }
  const recovered=await sweepHostedQueue(s,recoveryDefaults,pilot||accountOnly,window);
  const fail=(error?:unknown)=>{
    recovered.failed++;
    const key=error===undefined?"WINDOW_ELAPSED":queueFailure(error);
    recovered.failures[key]=(recovered.failures[key]??0)+1;
  };
  // Handlers that are already admitted must settle/return. The window is
  // enforced between handlers and in this module's own SQL selectors.
  const canStart=()=>{if(window.hasTime())return true;fail();return false;};
  if(pilot||accountOnly){
    // Shared dispatch is reserved for the full runtime. Recover only private
    // account chat and use its normal outbox; never invoke the mission sweep.
    const published=publish&&canStart()?await publishChatWake(rt,s.ownerId,env,undefined,true).catch(error=>{fail(error);return "EMPTY" as const;}):"EMPTY";
    if(recovered.failed)console.warn("AION_QUEUE_RECOVERY_PARTIAL",recovered.failures);
    return recovered.failed?"RECOVERY_PARTIAL":published;
  }
  // Rotate recovery polls durably. A pending provider or missing receipt can
  // leave updated_at unchanged indefinitely and must not occupy every sweep.
  // This schedules read/reconcile attempts only; it grants no execution lease.
  try{if(canStart()){
  const {rows:effects}=await window.query<{id:string}>(s.pool,`
    WITH due AS (
      SELECT id FROM tasks WHERE user_id=$1 AND kind='MISSION'
        AND authorized_scope='{"objectiveExecutor":"COGNITIVE_MISSION_V1","effect":"NONE"}'::jsonb
        AND (status='RECONCILING' OR (status='WAITING_EXTERNAL' AND EXISTS(SELECT 1 FROM operations o
          WHERE o.user_id=tasks.user_id AND o.task_id=tasks.id AND o.tool_id='mission.runner'
            AND o.status IN ('DISPATCHING','UNCERTAIN','CONFIRMED') AND o.provider_ref ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$'))
          OR (status='RUNNING' AND lease_owner LIKE 'aion-mission-tool-%' AND lease_until<=clock_timestamp()))
        AND (last_served_at IS NULL OR last_served_at<=clock_timestamp()-INTERVAL '90 seconds')
      ORDER BY last_served_at NULLS FIRST,updated_at,id
      LIMIT 4 FOR UPDATE SKIP LOCKED
    )
    UPDATE tasks t SET last_served_at=clock_timestamp()
    FROM due WHERE t.user_id=$1 AND t.id=due.id RETURNING t.id
  `,[s.ownerId]);
  for(const effect of effects){
    if(!canStart())break;
    try{await recoverMissionTool(rt,s.ownerId,effect.id,{env});}catch(error){fail(error);}
  }
  }}catch(error){fail(error);}
  if(missionToolsEnabled(env)&&canStart()){
    try{
      const {rows:waiting}=await window.query<{id:string}>(s.pool,`WITH due AS (
        SELECT id FROM tasks WHERE user_id=$1 AND kind='MISSION' AND status='WAITING_BUDGET'
          AND reason_code='INSUFFICIENT_BUDGET' AND pause_requested_at IS NULL AND cancel_requested_at IS NULL
          AND (last_served_at IS NULL OR last_served_at<=clock_timestamp()-interval '30 seconds')
        ORDER BY last_served_at NULLS FIRST,updated_at,id LIMIT 4 FOR UPDATE SKIP LOCKED
      )
      UPDATE tasks t SET last_served_at=clock_timestamp()
      FROM due WHERE t.user_id=$1 AND t.id=due.id RETURNING t.id`,[s.ownerId]);
      for(const {id} of waiting){
        if(!canStart())break;
        try{await resumeMissionToolBudget(rt,s.ownerId,id,env);}catch(error){fail(error);}
      }
    }catch(error){fail(error);}
  }
  const published=publish&&canStart()?await publishHostedQueue(rt,s.ownerId,env).catch(error=>{fail(error);return "EMPTY" as const;}):"EMPTY";
  if(recovered.failed)console.warn("AION_QUEUE_RECOVERY_PARTIAL",recovered.failures);
  return recovered.failed?"RECOVERY_PARTIAL":published;
}

/** No event-supplied owner or prompt is trusted. SDK performs transport
 * authentication; the executor checks the version and ownership in SQL. */
export async function handleHostedEvent(name:string,data:unknown,env:Record<string,string|undefined>=process.env,host:"native"|"awl"="awl"){
  if(!platformExecutorEnabled(env)&&!ownerChatPilotEnabled(env))return "DISABLED";
  const isWake=name==="aion.chat.wake.v1",isSweep=name==="aion.chat.recover.v1";
  const isTool=name===nativeMissionToolEvent;
  if(!isWake&&!isSweep&&!isTool)return "INVALID_EVENT";
  if(isTool&&(!paidExecutionEnabled(env)||
    !(host==="native"?nativeMissionDispatchReady(env.APP_ENV??"",env):awlTransportOperational(env))))return "DISABLED";
  const wake=wakeSchema.safeParse(data);
  if(isWake&&(!wake.success||wake.data.environment!=="production"))return "INVALID_EVENT";
  if(isSweep&&!wake.success&&data!==null&&data!==undefined&&(typeof data!=="object"||Array.isArray(data)||Object.keys(data).length!==0))return "INVALID_EVENT";
  const rt=getRuntime(env);
  if(isSweep&&wake.success){
    if(wake.data.environment!=="production"||!hostedChatEnabled(env))return "DISABLED";
    const s=await resolve(rt,env);if(!s)return "DISABLED";
    const pilot=ownerChatPilotEnabled(env)&&!paidExecutionEnabled(env);
    if(!await redriveProbedWake(s.pool,s.ownerId,wake.data,pilot))return "PROBE_ALREADY_RESOLVED";
    // In full mode leave ordering to the shared dispatcher when enabled.
    return !pilot&&sharedCoreDispatchEnabled(rt.config.appEnv,env)?publishHostedQueue(rt,s.ownerId,env):publishChatWake(rt,s.ownerId,env,wake.data.taskId);
  }
  if(isSweep)return recoverHostedChat(rt,env);
  const s=await resolve(rt,env,host);
  if(!s)return "DISABLED";
  if(isTool){
    const tool=missionToolWake.safeParse(data);
    if(!tool.success||!missionToolsEnabled(env)||!paidExecutionEnabled(env)||!cognitiveMissionEnabled(env)||!sharedCoreDispatchEnabled(rt.config.appEnv,env))return "DISABLED";
    const done=await executeMissionTool(rt,s.ownerId,tool.data,env);
    if(done)await publishHostedQueue(rt,s.ownerId,env);
    return done?"MISSION_TOOL_COMPLETED":"MISSION_TOOL_PENDING_OR_REVIEW";
  }
  if(!wake.success)return "INVALID_EVENT";
  // Use the chat-only admission policy here, too. resolve() binds the owner;
  // composePlatformExecutor disables project, mission and tool paths in the pilot.
  if(!hostedChatEnabled(env))return "DISABLED";
  // The SDK may still deliver previously accepted account turns. It cannot
  // host new account tasks admitted by the native-only version.
  if(host==="awl"&&!await acceptsLegacyChatWake(s.pool,s.ownerId,wake.data))return "STALE";
  const outcome=await s.executor.consume(wake.data);
  if(outcome==="COMPLETED"||outcome==="PARTIAL"||outcome==="BLOCKED"||outcome==="CONTINUE_QUEUED"||outcome==="WAITING_BUDGET"||outcome==="CANCELLED"){
    const accountOnly=host==="native"&&!missionSweepEnabled(rt.config.appEnv,env);
    const next=accountOnly?await publishChatWake(rt,s.ownerId,env,undefined,true):await publishHostedQueue(rt,s.ownerId,env);
    if(!accountOnly&&next==="EMPTY"&&cognitiveMissionEnabled(env)&&!sharedCoreDispatchEnabled(rt.config.appEnv,env))await publishHostedQueue(rt,s.ownerId,env);
  }
  return outcome;
}
