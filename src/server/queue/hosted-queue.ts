import type {AuthPool} from "../auth/identity.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";
import {getRuntime,type Runtime} from "../http/runtime.js";
import {composePlatformExecutor,platformExecutorEnabled,paidExecutionEnabled} from "./platform-executor.js";
import {recoverExpiredChat} from "./outbox.js";
import {resumePreEffect} from "./pre-effect-recovery.js";
import {wakeSchema} from "./chat-executor.js";

/** Re-open only the same version of a queued event after its transport
 * acknowledgement has aged out. A duplicate delivered event remains fenced. */
export async function redriveLostWakes(pool:AuthPool,userId:string){
  const {rows}=await pool.query(`
    UPDATE outbox o SET published_at=NULL,claimed_until=NULL,last_error='WAKE_REDRIVE'
    FROM tasks t WHERE o.user_id=$1 AND t.user_id=o.user_id AND t.id=o.aggregate_id
      AND o.event_type IN ('CHAT_ACCEPTED','CHAT_WAKE')
      AND t.kind='CHAT' AND t.status='QUEUED' AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
      AND t.version=CASE WHEN o.event_type='CHAT_ACCEPTED' THEN 1 ELSE (o.payload->>'expectedVersion')::int END
      AND o.published_at<=clock_timestamp()-interval '3 minutes'
      AND (o.claimed_until IS NULL OR o.claimed_until<=clock_timestamp())
    RETURNING o.id
  `,[userId]);
  return rows.length;
}
async function resolve(rt:Runtime,env:Record<string,string|undefined>){
  if(!rt.authPool||!rt.config.ownerGoogleSub)return null;
  const {rows:[owner]}=await rt.authPool.query<{id:string}>(
    "SELECT id FROM users WHERE google_issuer=$1 AND google_sub=$2 AND status='ACTIVE'",[GOOGLE_ISSUER,rt.config.ownerGoogleSub]);
  if(!owner)return null;
  const services=await composePlatformExecutor(rt,owner.id,env);
  return services?{...services,pool:rt.authPool,ownerId:owner.id,limits:rt.config.budget}:null;
}
/** Called after committed admission or from an explicit maintenance wake.
 * No idle polling, no provider call; a lost publication remains in SQL. */
export async function publishHostedQueue(rt:Runtime,ownerId:string,env:Record<string,string|undefined>=process.env){
  if(!paidExecutionEnabled(env))return "DISABLED";
  const services=await composePlatformExecutor(rt,ownerId,env);
  if(!services||!rt.authPool)return "DISABLED";
  const {rows:[state]}=await rt.authPool.query<{dispatch_enabled:boolean;busy:boolean}>(
    "SELECT c.dispatch_enabled,EXISTS(SELECT 1 FROM tasks t WHERE t.user_id=c.user_id AND t.kind='CHAT' AND t.status IN ('RUNNING','RECONCILING')) AS busy FROM system_controls c WHERE c.user_id=$1",[ownerId]);
  if(!state?.dispatch_enabled||state.busy)return "DEFERRED";
  return services.outbox.publishOne(ownerId,services.send);
}
type Services=NonNullable<Awaited<ReturnType<typeof resolve>>>;
export async function sweepHostedQueue(s:Services){
  const {rows:expired}=await s.pool.query<{id:string}>("SELECT id FROM tasks WHERE user_id=$1 AND kind='CHAT' AND status='RUNNING' AND lease_owner LIKE 'aion-chat-%' AND lease_until<=clock_timestamp() ORDER BY lease_until LIMIT 4",[s.ownerId]);
  for(const t of expired)if(!await resumePreEffect(s.pool,s.ownerId,t.id,s.limits))await recoverExpiredChat(s.pool,s.ownerId,t.id);
  const {rows:waiting}=await s.pool.query<{id:string}>("SELECT id FROM tasks WHERE user_id=$1 AND kind='CHAT' AND status='WAITING_BUDGET' ORDER BY created_at LIMIT 4",[s.ownerId]);
  for(const t of waiting)await resumePreEffect(s.pool,s.ownerId,t.id,s.limits);
  const {rows:staged}=await s.pool.query<{id:string}>("SELECT DISTINCT t.id FROM tasks t JOIN checkpoints c ON c.user_id=t.user_id AND c.task_id=t.id WHERE t.user_id=$1 AND t.kind='CHAT' AND t.status='RECONCILING' LIMIT 4",[s.ownerId]);
  for(const t of staged)await s.executor.recover(t.id);
  await redriveLostWakes(s.pool,s.ownerId);
}
/** No event-supplied owner or prompt is trusted. SDK performs transport
 * authentication; the executor checks the version and ownership in SQL. */
export async function handleHostedEvent(name:string,data:unknown,env:Record<string,string|undefined>=process.env){
  if(!platformExecutorEnabled(env))return "DISABLED";
  const isWake=name==="aion.chat.wake.v1",isSweep=name==="aion.chat.recover.v1";
  if(!isWake&&!isSweep)return "INVALID_EVENT";
  const wake=wakeSchema.safeParse(data);
  if(isWake&&(!wake.success||wake.data.environment!=="production"))return "INVALID_EVENT";
  if(isSweep&&data!==null&&data!==undefined&&(typeof data!=="object"||Object.keys(data).length!==0))return "INVALID_EVENT";
  const rt=getRuntime(env),s=await resolve(rt,env);
  if(!s)return "DISABLED";
  if(isSweep){
    await sweepHostedQueue(s);
    return publishHostedQueue(rt,s.ownerId,env);
  }
  if(!wake.success)return "INVALID_EVENT";
  if(!paidExecutionEnabled(env))return "DISABLED";
  const outcome=await s.executor.consume(wake.data);
  if(outcome==="COMPLETED"||outcome==="PARTIAL"||outcome==="BLOCKED"||outcome==="CONTINUE_QUEUED"||outcome==="WAITING_BUDGET")await publishHostedQueue(rt,s.ownerId,env);
  return outcome;
}
