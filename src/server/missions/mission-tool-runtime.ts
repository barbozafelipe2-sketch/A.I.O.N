import {productionFeature} from "../config/production-feature.js";
import {artifactFeatureEnabled} from "../artifacts/flags.js";
import {appendConversationEvent,lockConversation} from "../chat/events.js";
import {readMissionArtifactDrafts} from "./artifact-draft-source.js";
import {budgetQuoteFits} from "../queue/pre-effect-recovery.js";
import {paramsHash as canonicalParamsHash} from "../security/approvals.js";
import {dispatchRegisteredTool,toolSchemaVersion} from "../queue/tool-registry.js";
import {createHash,randomUUID} from "node:crypto";
import {z} from "zod";
import {isRunnerEnabled} from "../settings/settings-service.js";
import type {AuthPool,AuthClient} from "../auth/identity.js";
import type {Runtime} from "../http/runtime.js";
import {PostgresControls} from "../budget/postgres-controls.js";
import {DurableDispatch} from "../budget/durable-dispatch.js";
import {netlifyIndependentJournal} from "../journal/blob-journal.js";
import {advanceMissionArtifactProduction,readPrivate,submission} from "../artifacts/delivery.js";
import {executeWorkspaceWrite,prepareWorkspaceWrite,missionWriteEnabled,reconcileDriveCreate,reconcileBoundCalendarCreate,reconcileBoundGmailSend,reconcileAcceptedWorkspaceWrite} from "../integrations/workspace/hosted-write.js";
import {grant,oauthServices,settings} from "../integrations/workspace/oauth.js";
import {composeImageSlot} from "../media/gateway-image.js";
import {renderImage} from "../media/image.js";
import {persistImageArtifact} from "../artifacts/image-artifact.js";
import {composeCodeRunner,runnerDispatchAvailability,netlifyRunnerUnavailable,verifiedRunnerCostReport,terminalRunnerCostSchema,type RunnerTransport} from "../coding/netlify-runner.js";
import {prepareCodeReview,runnerChecksPassed,verifyExistingCodeReview} from "../coding/runner.js";
import {createNetlifyWorkerTransport} from "../coding/netlify-worker-transport.js";
import {missionStepInput,missionToolReceipt,needsApproval,effectKind,toolParams,missionApprovalCeiling,missionImageQuote,type PreparedTool,type MissionToolReceipt} from "./mission-tool-contract.js";

const scope=JSON.stringify({objectiveExecutor:"COGNITIVE_MISSION_V1",effect:"NONE"});
const hash=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
export const missionToolHash=(p:PreparedTool)=>hash(JSON.stringify(toolParams(p)));
export const missionApprovalHash=(p:PreparedTool)=>canonicalParamsHash(toolParams(p));
const approvalAction=(p:PreparedTool)=>effectKind(p.spec)+":v1";
const approvalResource=(step:string,session:string)=>JSON.stringify({stepId:step,sessionId:session});
/** Exact approval ceiling per kind: Workspace writes are homologated at
 * zero marginal cost and images at the fixed quote bound into the spec
 * (missionApprovalCeiling, one microdollar hold otherwise); a Runner job
 * is approved up to the exact ceiling the owner authorized in the
 * prepared request. */
const approvalMaxCost=(p:PreparedTool)=>missionApprovalCeiling(p.spec);
export const missionToolsEnabled=(env:Record<string,string|undefined>=process.env)=>productionFeature(env,"AION_MISSION_TOOLS_ENABLED");
const pricingVersion="mission-tool-v1";
const workerPrefix="aion-mission-tool-";
type Row={id:string;project_id?:string|null;user_id:string;step_id:string;plan_id:string;input_ref:string;fence:number;step_fence:number;worker:string;epoch:number;deadline_at?:Date|null};
type Stored={receipt:MissionToolReceipt;reservationId:string};
const staged=z.object({receipt:missionToolReceipt,reservationId:z.string().uuid()}).strict();
async function tx<T>(pool:AuthPool,fn:(db:AuthClient)=>Promise<T>){
  const db=await pool.connect();try{await db.query("BEGIN");const result=await fn(db);await db.query("COMMIT");return result;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
// Call after the control lock and before any task/step lock in the transaction.
// Manual missions never emit chat events and keep their original lock path.
async function lockMissionConversation(db:AuthClient,user:string,task:string){
  const {rows:[row]}=await db.query<{conversation_id:string|null}>(`
    SELECT conversation_id FROM tasks WHERE user_id=$1 AND id=$2
      AND kind='MISSION' AND authorized_scope=$3::jsonb AND acceptance ? 'chatOrigin'`,[user,task,scope]);
  const id=row?.conversation_id;
  if(!id)return null;
  if(!await lockConversation(db,user,id))throw Error("MISSION_CONVERSATION_MISSING");
  return id;
}
async function emitMissionProgress(db:AuthClient,user:string,task:string,conversationId:string|null){
  if(!conversationId)return;
  const {rows:[head]}=await db.query<{version:number}>(`
    SELECT version FROM tasks WHERE user_id=$1 AND id=$2 AND conversation_id=$3
      AND kind='MISSION' AND authorized_scope=$4::jsonb AND acceptance ? 'chatOrigin'`,[user,task,conversationId,scope]);
  if(!head)throw Error("MISSION_PROGRESS_SCOPE");
  await appendConversationEvent(db,{userId:user,conversationId,eventType:"TASK_MISSION_UPDATED",entityId:task,entityVersion:head.version});
}
async function event(db:AuthClient,user:string,task:string,from:string,to:string,reason:string,ref:string|null,conversationId:string|null){
  await db.query("INSERT INTO task_events(user_id,task_id,event_seq,event_type,from_status,to_status,actor_type,reason_code,evidence_ref) SELECT $1,$2,COALESCE(MAX(event_seq),0)+1,'MISSION_TRANSITION',$3,$4,'SYSTEM',$5,$6 FROM task_events WHERE user_id=$1 AND task_id=$2",[user,task,from,to,reason,ref]);
  await emitMissionProgress(db,user,task,conversationId);
}
function prepared(raw:string){const v=missionStepInput.parse(JSON.parse(raw));if(!v.prepared||!v.tool||JSON.stringify(v.tool)!==JSON.stringify(v.prepared.spec))throw Error("MISSION_TOOL_SCOPE");return v.prepared;}
async function approvalLive(db:Pick<AuthPool,"query">,user:string,task:string,step:string,p:PreparedTool,consumed=false){
  if(!needsApproval(p.spec))return true;
  const a=p.approval;
  if(!a||!a.approvalId||a.expiresAt<=Date.now()||a.paramsHash!==missionApprovalHash(p))return false;
  const {rows}=await db.query(`SELECT a.id FROM approvals a
    JOIN sessions s ON s.user_id=a.user_id AND s.id=$7 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    WHERE a.id=$1 AND a.user_id=$2 AND a.task_id=$3 AND a.operation_id=$4 AND a.action=$5 AND a.params_hash=$6 AND a.resource=$8
      AND a.status=$9 AND a.expires_at>clock_timestamp() AND a.max_dispatches=1
      AND a.max_cost_microusd=$10 AND a.consumed_dispatches=CASE WHEN $9='CONSUMED' THEN 1 ELSE 0 END
      AND ($9<>'CONSUMED' OR EXISTS(SELECT 1 FROM approval_dispatches d JOIN operations o ON o.id=d.operation_id AND o.user_id=a.user_id
          WHERE d.approval_id=a.id AND d.operation_id=a.operation_id AND d.attempt_no=1 AND o.approval_id=a.id AND o.status='DISPATCHING'))
  `,[a.approvalId,user,task,p.operationId,approvalAction(p),a.paramsHash,a.sessionId,approvalResource(step,a.sessionId),consumed?"CONSUMED":"APPROVED",approvalMaxCost(p)]);
  return rows.length===1;
}
async function consumeMissionApproval(db:AuthClient,c:Row,p:PreparedTool,approvalId:string|null,attemptNo:number,quote:number){
  if(!needsApproval(p.spec))return approvalId===null;
  const a=p.approval;
  if(!a?.approvalId||a.approvalId!==approvalId||attemptNo!==1||quote>approvalMaxCost(p))return false;
  const {rows:[consumed]}=await db.query(`UPDATE approvals SET status='CONSUMED',consumed_dispatches=1,consumed_cost_microusd=$8,consumed_at=clock_timestamp(),version=version+1
    WHERE id=$1 AND user_id=$2 AND task_id=$3 AND operation_id=$4 AND action=$5 AND params_hash=$6 AND resource=$7
      AND status='APPROVED' AND expires_at>clock_timestamp() AND max_dispatches=1 AND consumed_dispatches=0 AND consumed_cost_microusd=0
      AND max_cost_microusd>=$8 RETURNING id
  `,[approvalId,c.user_id,c.id,p.operationId,approvalAction(p),missionApprovalHash(p),approvalResource(c.step_id,a.sessionId),quote]);
  if(!consumed)return false;
  await db.query("INSERT INTO approval_dispatches(approval_id,operation_id,attempt_no,authorized_cost_microusd) VALUES($1,$2,$3,$4)",[approvalId,p.operationId,attemptNo,quote]);
  return true;
}
export async function approveMissionTool(pool:AuthPool,user:string,task:string,step:string,paramsHash:string,sessionId:string,expiresAt:number,nonce:string,approvalId:string,decision:"approve"|"deny"){
  return tx(pool,async db=>{
    await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[user]);
    const conversationId=await lockMissionConversation(db,user,task);
    const {rows:[row]}=await db.query<{input_ref:string}>(`
      SELECT s.input_ref FROM tasks t JOIN plan_versions p ON p.user_id=t.user_id AND p.task_id=t.id AND p.version_no=t.active_plan_version
      JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=p.id
      WHERE t.user_id=$1 AND t.id=$2 AND t.authorized_scope=$3::jsonb AND t.status='WAITING_APPROVAL'
        AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
        AND (t.deadline_at IS NULL OR t.deadline_at>clock_timestamp()) AND s.id=$4 AND s.kind='TOOL' AND s.status='WAITING' FOR UPDATE OF t,s
    `,[user,task,scope,step]);
    if(!row)return false;
    const input=missionStepInput.parse(JSON.parse(row.input_ref)),p=prepared(row.input_ref);
    if((p.spec.kind!=="workspace_write"&&p.spec.kind!=="runner"&&p.spec.kind!=="image")||missionApprovalHash(p)!==paramsHash||expiresAt<=Date.now())return false;
    const resource=approvalResource(step,sessionId);
    const {rows:[pending]}=await db.query(`INSERT INTO approvals(id,user_id,task_id,operation_id,action,resource,params_hash,max_cost_microusd,
      max_dispatches,consumed_cost_microusd,nonce_hash,status,expires_at)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,1,0,$9,'PENDING',to_timestamp($10::double precision/1000)
      FROM sessions WHERE user_id=$2 AND id=$11 AND revoked_at IS NULL AND expires_at>clock_timestamp()
      ON CONFLICT (nonce_hash) DO NOTHING RETURNING id`,[approvalId,user,task,p.operationId,approvalAction(p),resource,paramsHash,approvalMaxCost(p),hash(nonce),expiresAt,sessionId]);
    if(!pending)return false;
    const {rows:[approved]}=await db.query("UPDATE approvals SET status=$3,approved_at=CASE WHEN $3='APPROVED' THEN clock_timestamp() ELSE NULL END,decided_by=$2,version=version+1 WHERE id=$1 AND version=1 AND status='PENDING' AND expires_at>clock_timestamp() RETURNING id",[approvalId,user,decision==="approve"?"APPROVED":"DENIED"]);
    if(!approved)throw Error("MISSION_APPROVAL_EXPIRED");
    if(decision==="deny"){
      await db.query("UPDATE tasks SET status='BLOCKED',reason_code='MISSION_TOOL_OWNER_DENIED',version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[user,task]);
      await event(db,user,task,"WAITING_APPROVAL","BLOCKED","MISSION_TOOL_OWNER_DENIED",p.operationId,conversationId);
      return true;
    }
    const next={...p,approval:{approvalId,sessionId,expiresAt,paramsHash}};
    await db.query("UPDATE steps SET input_ref=$3,version=version+1 WHERE user_id=$1 AND id=$2",[user,step,JSON.stringify({...input,prepared:next})]);
    await db.query("UPDATE tasks SET status='QUEUED',reason_code='MISSION_TOOL_APPROVED',version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[user,task]);
    await event(db,user,task,"WAITING_APPROVAL","QUEUED","MISSION_TOOL_APPROVED",p.operationId,conversationId);
    return true;
  });
}
export const missionToolWake=z.object({schemaVersion:z.literal(1),taskId:z.string().uuid(),stepId:z.string().uuid(),operationId:z.string().uuid()}).strict();
export type MissionToolWake=z.infer<typeof missionToolWake>;
async function claim(pool:AuthPool,user:string,wake:MissionToolWake){
  const task=wake.taskId;
  return tx(pool,async db=>{
    const {rows:[control]}=await db.query<{control_epoch:number}>("SELECT c.control_epoch FROM system_controls c JOIN users u ON u.id=c.user_id AND u.status='ACTIVE' WHERE c.user_id=$1 AND c.dispatch_enabled FOR UPDATE OF c",[user]);
    if(!control)return null;
    const conversationId=await lockMissionConversation(db,user,task);
    const {rows:[row]}=await db.query<{id:string;project_id:string|null;step_id:string;plan_id:string;input_ref:string;deadline_at:Date|null}>(`
      SELECT t.id,t.project_id,t.deadline_at,s.id AS step_id,p.id AS plan_id,s.input_ref FROM tasks t
      JOIN plan_versions p ON p.user_id=t.user_id AND p.task_id=t.id AND p.version_no=t.active_plan_version
      JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=p.id
      WHERE t.user_id=$1 AND t.id=$2 AND t.kind='MISSION' AND (t.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=t.user_id AND p.id=t.project_id AND p.status='ACTIVE')) AND t.authorized_scope=$3::jsonb
        AND t.status='QUEUED' AND t.lease_owner IS NULL AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
        AND (t.deadline_at IS NULL OR t.deadline_at>clock_timestamp())
        AND s.kind='TOOL' AND s.status='WAITING' AND s.id=$4 AND s.input_ref::jsonb->'prepared'->>'operationId'=$5
        AND NOT EXISTS(SELECT 1 FROM step_dependencies d JOIN steps dep ON dep.user_id=d.user_id AND dep.id=d.depends_on_step_id WHERE d.user_id=t.user_id AND d.step_id=s.id AND dep.status<>'DONE')
      ORDER BY s.created_at LIMIT 1 FOR UPDATE OF t,s
    `,[user,task,scope,wake.stepId,wake.operationId]);
    if(!row)return null;
    const p=prepared(row.input_ref);
    if(!await approvalLive(db,user,task,row.step_id,p)){
      await db.query("UPDATE tasks SET status='WAITING_APPROVAL',reason_code='MISSION_TOOL_APPROVAL_EXPIRED',version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[user,task]);
      await emitMissionProgress(db,user,task,conversationId);
      return null;
    }
    const worker=workerPrefix+randomUUID();
    const {rows:[op]}=await db.query("INSERT INTO operations(id,user_id,task_id,step_id,tool_id,tool_version,params_hash,risk,status,correlation_key,approval_id) VALUES($1,$2,$3,$4,$5,1,$6,$7,'PREPARED',$8,$9) ON CONFLICT(id) DO UPDATE SET approval_id=EXCLUDED.approval_id WHERE operations.user_id=EXCLUDED.user_id AND operations.task_id=EXCLUDED.task_id AND operations.step_id=EXCLUDED.step_id AND operations.tool_id=EXCLUDED.tool_id AND operations.tool_version=EXCLUDED.tool_version AND operations.params_hash=EXCLUDED.params_hash AND operations.status='PREPARED' AND NOT EXISTS(SELECT 1 FROM operation_attempts x WHERE x.operation_id=operations.id) AND NOT EXISTS(SELECT 1 FROM budget_reservations x WHERE x.operation_id=operations.id) AND NOT EXISTS(SELECT 1 FROM checkpoints x WHERE x.user_id=operations.user_id AND x.step_id=operations.step_id) RETURNING id",[p.operationId,user,task,row.step_id,effectKind(p.spec),missionToolHash(p),needsApproval(p.spec)?"MEDIUM":"LOW","mission-tool:"+p.operationId,p.approval?.approvalId??null]);
    if(!op)return null;
    const {rows:[t]}=await db.query<{fence:number}>("UPDATE tasks SET status='RUNNING',lease_owner=$3,lease_until=clock_timestamp()+interval '240 seconds',fence=fence+1,version=version+1,updated_at=clock_timestamp(),last_served_at=clock_timestamp() WHERE user_id=$1 AND id=$2 RETURNING fence",[user,task,worker]);
    const {rows:[s]}=await db.query<{fence:number}>("UPDATE steps SET status='RUNNING',lease_owner=$3,lease_until=clock_timestamp()+interval '240 seconds',fence=fence+1,version=version+1 WHERE user_id=$1 AND id=$2 RETURNING fence",[user,row.step_id,worker]);
    if(!t||!s)throw Error("MISSION_TOOL_CLAIM_FAILED");
    await emitMissionProgress(db,user,task,conversationId);
    return {...row,user_id:user,fence:t.fence,step_fence:s.fence,worker,epoch:control.control_epoch};
  });
}
async function live(db:Pick<AuthPool,"query">,c:Row,p:PreparedTool,consumed=false){
  const {rows:[row]}=await db.query<{input_ref:string}>(`
    SELECT s.input_ref FROM tasks t JOIN system_controls ctl ON ctl.user_id=t.user_id AND ctl.dispatch_enabled
    JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.id=$3
    JOIN plan_versions pv ON pv.user_id=t.user_id AND pv.task_id=t.id AND pv.id=s.plan_version_id AND pv.version_no=t.active_plan_version
    WHERE t.user_id=$1 AND t.id=$2 AND t.authorized_scope=$4::jsonb AND t.status='RUNNING' AND s.status='RUNNING'
      AND t.lease_owner=$5 AND s.lease_owner=$5 AND t.fence=$6 AND s.fence=$7 AND t.lease_until>clock_timestamp() AND s.lease_until>clock_timestamp()
      AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL AND ctl.control_epoch=$8
      AND (t.deadline_at IS NULL OR t.deadline_at>clock_timestamp())
  `,[c.user_id,c.id,c.step_id,scope,c.worker,c.fence,c.step_fence,c.epoch]);
  return !!row&&missionToolHash(prepared(row.input_ref))===missionToolHash(p)&&await approvalLive(db,c.user_id,c.id,c.step_id,p,consumed);
}
function preparedArtifactSources(p:PreparedTool){
  if(p.artifactSource&&p.artifactSources)throw Error("MISSION_ARTIFACT_DRAFT_CONFLICT");
  return p.artifactSources??(p.artifactSource?[p.artifactSource]:undefined);
}
function preflight(p:PreparedTool,env:Record<string,string|undefined>){
  if(p.spec.kind==="artifact"){
    const hasInline=p.value!==undefined, hasReference=preparedArtifactSources(p)!==undefined;
    if(!artifactFeatureEnabled(env)||hasInline===hasReference)throw Error("ARTIFACT_DISABLED");
    if(hasInline)submission.parse({id:p.operationId,taskRef:p.operationId,name:p.spec.name,kind:p.spec.format,source:"generate",value:p.value});
    return 1; // no additional paid provider call; reserve minimum positive unit
  }
  if(p.spec.kind==="workspace_write"){
    if(!missionWriteEnabled(p.spec.input,env))throw Error("WORKSPACE_WRITE_DISABLED");
    return missionApprovalCeiling(p.spec);
  }
  if(p.spec.kind==="image"){
    const quote=missionImageQuote(env,p.spec.slot);
    if(!quote||quote.ceiling!==p.spec.ceiling)throw Error("IMAGE_QUOTE_CHANGED");
    return quote.ceiling;
  }
  if(p.spec.kind==="runner"){
    return Math.max(1,p.spec.request.ceiling);
  }
  throw Error(netlifyRunnerUnavailable);
}
async function stageLiveReceipt(pool:AuthPool,c:Row,p:PreparedTool,manifest:string){
  return tx(pool,async db=>{
    await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[c.user_id]);
    const {rows:[current]}=await db.query(`SELECT o.id FROM tasks t
      JOIN plan_versions pv ON pv.user_id=t.user_id AND pv.task_id=t.id AND pv.version_no=t.active_plan_version
      JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=pv.id
      JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id AND o.step_id=s.id
      WHERE t.user_id=$1 AND t.id=$2 AND s.id=$3 AND pv.id=$4 AND t.authorized_scope=$5::jsonb
        AND t.status='RUNNING' AND s.status='RUNNING' AND o.status='DISPATCHING' AND o.id=$6 AND o.params_hash=$7
        AND t.lease_owner=$8 AND s.lease_owner=$8 AND t.fence=$9 AND s.fence=$10
        AND t.lease_until>clock_timestamp() AND s.lease_until>clock_timestamp()
      FOR UPDATE OF t,s,o`,[c.user_id,c.id,c.step_id,c.plan_id,scope,p.operationId,missionToolHash(p),c.worker,c.fence,c.step_fence]);
    if(!current)return false;
    await db.query("INSERT INTO checkpoints(user_id,task_id,step_id,plan_version_id,fence,checkpoint_no,manifest_ref) VALUES($1,$2,$3,$4,$5,1,$6)",[c.user_id,c.id,c.step_id,c.plan_id,c.step_fence,manifest]);
    return true;
  });
}
const runnerJobId=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/;
const runnerWaitObserved=Symbol("RUNNER_WAIT_OBSERVED");
const runnerPendingCodes=new Set(["RUNNER_JOB_PENDING","RUNNER_JOB_RUNNING","RUNNER_COST_PENDING","RUNNER_RESULT_INCOMPLETE","RUNNER_CHECKS_PENDING"]);
function runnerPending(error:unknown):boolean{return error instanceof Error&&runnerPendingCodes.has(error.message);}
type RunnerWaitBinding={user:string;task:string;step:string;plan:string;operation:string;paramsHash:string;jobId:string;taskFence:number;stepFence:number};
async function parkAcceptedRunner(pool:AuthPool,b:RunnerWaitBinding,liveClaim?:{worker:string;epoch:number}){
  if(!runnerJobId.test(b.jobId))return false;
  return tx(pool,async db=>{
    await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[b.user]);
    const conversationId=await lockMissionConversation(db,b.user,b.task);
    const claimClause=liveClaim?
      `t.status='RUNNING' AND s.status='RUNNING' AND t.lease_owner=$11 AND s.lease_owner=$11
        AND t.lease_until>clock_timestamp() AND s.lease_until>clock_timestamp()
        AND c.dispatch_enabled AND c.control_epoch=$12`:
      `(t.status='RECONCILING' OR (t.status='RUNNING' AND t.lease_owner LIKE 'aion-mission-tool-%'
        AND t.lease_until<=clock_timestamp()))
        AND (s.status='RECONCILING' OR (s.status='RUNNING' AND s.lease_until<=clock_timestamp()))`;
    const {rows:[row]}=await db.query<{status:string}>(`
      SELECT t.status FROM tasks t
      JOIN system_controls c ON c.user_id=t.user_id
      JOIN plan_versions pv ON pv.user_id=t.user_id AND pv.task_id=t.id AND pv.version_no=t.active_plan_version
      JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=pv.id
      JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id AND o.step_id=s.id
      WHERE t.user_id=$1 AND t.id=$2 AND s.id=$3 AND pv.id=$4 AND t.authorized_scope=$5::jsonb
        AND o.id=$6 AND o.params_hash=$7 AND o.provider_ref=$8 AND o.tool_id='mission.runner'
        AND o.status IN ('DISPATCHING','UNCERTAIN') AND t.fence=$9 AND s.fence=$10
        AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM checkpoints cp WHERE cp.user_id=s.user_id AND cp.step_id=s.id AND cp.checkpoint_no=1)
        AND (${claimClause}) FOR UPDATE OF t,s,o`,
      [b.user,b.task,b.step,b.plan,scope,b.operation,b.paramsHash,b.jobId,b.taskFence,b.stepFence,...(liveClaim?[liveClaim.worker,liveClaim.epoch]:[])]);
    if(!row)return false;
    await db.query("UPDATE steps SET status='RECONCILING',lease_owner=NULL,lease_until=NULL,version=version+1 WHERE user_id=$1 AND id=$2",[b.user,b.step]);
    await db.query("UPDATE tasks SET status='WAITING_EXTERNAL',reason_code='RUNNER_PROVIDER_PENDING',lease_owner=NULL,lease_until=NULL,version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[b.user,b.task]);
    await event(db,b.user,b.task,row.status,"WAITING_EXTERNAL","RUNNER_PROVIDER_PENDING",b.operation,conversationId);
    return true;
  });
}

async function project(pool:AuthPool,user:string,task:string,step:string,record:Stored){
  return tx(pool,async db=>{
    await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[user]);
    const conversationId=await lockMissionConversation(db,user,task);
    const {rows:[h]}=await db.query<{status:string;cancel_requested_at:Date|null;pause_requested_at:Date|null;deadline_passed:boolean}>("SELECT status,cancel_requested_at,pause_requested_at,COALESCE(deadline_at<=clock_timestamp(),false) AS deadline_passed FROM tasks WHERE user_id=$1 AND id=$2 FOR UPDATE",[user,task]);
    const {rows:[s]}=await db.query<{status:string;output_ref:string|null}>("SELECT s.status,s.output_ref FROM steps s JOIN tasks t ON t.id=s.task_id AND t.user_id=s.user_id JOIN plan_versions p ON p.id=s.plan_version_id AND p.user_id=s.user_id AND p.task_id=s.task_id AND p.version_no=t.active_plan_version WHERE s.user_id=$1 AND s.task_id=$2 AND s.id=$3 FOR UPDATE OF s",[user,task,step]);
    const {rows:[proof]}=await db.query<{id:string;amount_microusd:string;enforce_limits:boolean}>("SELECT o.id,r.amount_microusd,NOT EXISTS(SELECT 1 FROM audit_events e WHERE e.user_id=r.user_id AND e.resource_id=r.id::text AND e.event_type='BUDGET_INTENT' AND e.safe_metadata->'enforceLimits'='false'::jsonb) AS enforce_limits FROM operations o JOIN budget_reservations r ON r.user_id=o.user_id AND r.operation_id=o.id AND r.status='SETTLED' WHERE o.user_id=$1 AND o.task_id=$2 AND o.step_id=$3 AND o.id=$4 AND o.params_hash=$5 AND o.status='CONFIRMED' AND r.id=$6",[user,task,step,record.receipt.operationId,record.receipt.paramsHash,record.reservationId]);
    if(!h||!s||!proof)throw Error("MISSION_TOOL_PROOF");
    const output=JSON.stringify(record.receipt);
    // A financial receipt confirms a billable effect, not an accepted code result.
    const checksUnverified=record.receipt.kind==="runner"&&!runnerChecksPassed(record.receipt.value);
    const overrun=proof.enforce_limits!==false&&record.receipt.kind==="runner"&&record.receipt.actualMicrousd>Number(proof.amount_microusd);
    const terminalOnly=record.receipt.kind==="runner"&&terminalRunnerCostSchema.safeParse(record.receipt.value).success;
    const notAccepted=checksUnverified||overrun||terminalOnly;
    if(s.status==="DONE"||(s.status==="FAILED"&&notAccepted)){
      if(s.output_ref!==output)throw Error("MISSION_TOOL_PROJECTION_CONFLICT");return true;
    }
    if(!["RUNNING","RECONCILING"].includes(s.status)||!["RUNNING","RECONCILING"].includes(h.status))throw Error("MISSION_TOOL_STEP_CHANGED");
    const next=h.cancel_requested_at?"CANCELLED":notAccepted?"PARTIAL":h.pause_requested_at?"PAUSED":h.deadline_passed?"PARTIAL":"QUEUED";
    const reason=overrun?"RUNNER_BUDGET_OVERRUN":terminalOnly?"RUNNER_TERMINAL_COST_RECONCILED":checksUnverified?"RUNNER_CHECKS_NOT_PASSED":next==="PAUSED"?"OWNER_PAUSED_QUEUED":h.deadline_passed?"MISSION_DEADLINE_EXPIRED":"MISSION_TOOL_CONFIRMED";
    await db.query("UPDATE steps SET status=$4,output_ref=$3,lease_owner=NULL,lease_until=NULL,version=version+1 WHERE user_id=$1 AND id=$2",[user,step,output,notAccepted?"FAILED":"DONE"]);
    await db.query("UPDATE tasks SET status=$3,reason_code=$4,lease_owner=NULL,lease_until=NULL,version=version+1,updated_at=clock_timestamp(),last_served_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[user,task,next,reason]);
    await event(db,user,task,h.status,next,reason,record.receipt.operationId,conversationId);return true;
  });
}
async function block(pool:AuthPool,c:Row,reason:string){
  await tx(pool,async db=>{
    await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[c.user_id]);
    const conversationId=await lockMissionConversation(db,c.user_id,c.id);
    const {rows:[row]}=await db.query("UPDATE tasks SET status=CASE WHEN cancel_requested_at IS NULL THEN 'BLOCKED' ELSE 'CANCELLED' END,reason_code=$5,lease_owner=NULL,lease_until=NULL,version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2 AND lease_owner=$3 AND fence=$4 AND status='RUNNING' RETURNING id",[c.user_id,c.id,c.worker,c.fence,reason]);
    if(row){await db.query("UPDATE steps SET status='FAILED',lease_owner=NULL,lease_until=NULL,version=version+1 WHERE user_id=$1 AND id=$2 AND fence=$3",[c.user_id,c.step_id,c.step_fence]);
      const {rows:[current]}=await db.query<{status:string}>("SELECT status FROM tasks WHERE user_id=$1 AND id=$2",[c.user_id,c.id]);
      await event(db,c.user_id,c.id,"RUNNING",current?.status??"BLOCKED",reason,c.step_id,conversationId);}
  });
}

async function parkMissionBudget(pool:AuthPool,c:Row,p:PreparedTool,quote:number){
  return tx(pool,async db=>{
    await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[c.user_id]);
    const conversationId=await lockMissionConversation(db,c.user_id,c.id);
    const {rows:[task]}=await db.query<{pause_requested_at:Date|null;cancel_requested_at:Date|null}>("SELECT pause_requested_at,cancel_requested_at FROM tasks WHERE user_id=$1 AND id=$2 AND status='RUNNING' AND lease_owner=$3 AND fence=$4 FOR UPDATE",[c.user_id,c.id,c.worker,c.fence]);
    if(!task)return false;
    const {rows:[op]}=await db.query(`SELECT o.id FROM operations o JOIN steps s ON s.user_id=o.user_id AND s.task_id=o.task_id AND s.id=o.step_id
      WHERE o.user_id=$1 AND o.task_id=$2 AND s.id=$3 AND s.status='RUNNING' AND s.lease_owner=$4 AND s.fence=$5 AND o.id=$6 AND o.status='PREPARED'
        AND NOT EXISTS(SELECT 1 FROM operation_attempts x WHERE x.operation_id=o.id)
        AND NOT EXISTS(SELECT 1 FROM budget_reservations x WHERE x.operation_id=o.id)
        AND NOT EXISTS(SELECT 1 FROM checkpoints x WHERE x.user_id=s.user_id AND x.step_id=s.id) FOR UPDATE OF s,o`,[c.user_id,c.id,c.step_id,c.worker,c.step_fence,p.operationId]);
    if(!op)return false;
    const next=task.cancel_requested_at?"CANCELLED":task.pause_requested_at?"PAUSED":"WAITING_BUDGET";
    const reason=next==="PAUSED"?"OWNER_PAUSED_BUDGET":next==="CANCELLED"?"OWNER_CANCELLED":"INSUFFICIENT_BUDGET";
    const input=missionStepInput.parse(JSON.parse(c.input_ref));
    await db.query("UPDATE steps SET status='WAITING',input_ref=$3,lease_owner=NULL,lease_until=NULL,fence=fence+1,version=version+1 WHERE user_id=$1 AND id=$2",[c.user_id,c.step_id,JSON.stringify({...input,prepared:{...p,budgetQuoteMicrousd:quote}})]);
    await db.query("UPDATE tasks SET status=$3,reason_code=$4,lease_owner=NULL,lease_until=NULL,fence=fence+1,version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[c.user_id,c.id,next,reason]);
    await event(db,c.user_id,c.id,"RUNNING",next,reason,p.operationId,conversationId);
    return true;
  });
}

export async function resumeMissionToolBudget(rt:Runtime,user:string,task:string,env:Record<string,string|undefined>){
  const pool=rt.authPool;if(!pool||!missionToolsEnabled(env))return false;
  return tx(pool,async db=>{
    const {rows:[control]}=await db.query<{dispatch_enabled:boolean}>("SELECT dispatch_enabled FROM system_controls WHERE user_id=$1 FOR UPDATE",[user]);
    if(!control?.dispatch_enabled)return false;
    const conversationId=await lockMissionConversation(db,user,task);
    const {rows:[row]}=await db.query<{step_id:string;input_ref:string;operation_id:string}>(`SELECT s.id AS step_id,s.input_ref,o.id AS operation_id FROM tasks t
      JOIN plan_versions pv ON pv.user_id=t.user_id AND pv.task_id=t.id AND pv.version_no=t.active_plan_version
      JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=pv.id
      JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id AND o.step_id=s.id
      WHERE t.user_id=$1 AND t.id=$2 AND t.authorized_scope=$3::jsonb AND t.status='WAITING_BUDGET'
        AND t.reason_code='INSUFFICIENT_BUDGET' AND t.lease_owner IS NULL AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
        AND (t.deadline_at IS NULL OR t.deadline_at>clock_timestamp())
        AND s.kind='TOOL' AND s.status='WAITING' AND o.status='PREPARED'
        AND NOT EXISTS(SELECT 1 FROM operation_attempts x WHERE x.operation_id=o.id)
        AND NOT EXISTS(SELECT 1 FROM budget_reservations x WHERE x.operation_id=o.id)
        AND NOT EXISTS(SELECT 1 FROM checkpoints x WHERE x.user_id=s.user_id AND x.step_id=s.id)
      FOR UPDATE OF t,s,o`,[user,task,scope]);
    if(!row)return false;
    const p=prepared(row.input_ref);let quote:number;
    try{quote=preflight(p,env);}catch{return false;}
    if(p.operationId!==row.operation_id||p.budgetQuoteMicrousd!==quote||!await budgetQuoteFits(db,user,quote,rt.config.budget,task))return false;
    const allowed=await approvalLive(db,user,task,row.step_id,p);
    const next=allowed?"QUEUED":"WAITING_APPROVAL",reason=allowed?"MISSION_BUDGET_RESUMED":"MISSION_TOOL_APPROVAL_EXPIRED";
    await db.query("UPDATE tasks SET status=$3,reason_code=$4,available_at=clock_timestamp(),updated_at=clock_timestamp(),version=version+1 WHERE user_id=$1 AND id=$2",[user,task,next,reason]);
    await event(db,user,task,"WAITING_BUDGET",next,reason,p.operationId,conversationId);
    return true;
  });
}

const workspaceEvidence=z.object({state:z.literal("CONFIRMED"),fileId:z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  providerRef:z.string().min(1).max(1000),responseHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();

async function verifyWorkspaceReceipt(pool:AuthPool,user:string,p:PreparedTool){
  if(p.spec.kind!=="workspace_write")return null;
  const input=p.spec.input;
  const {rows:[row]}=await pool.query<{response_ref:string}>(`SELECT response_ref FROM api_idempotency WHERE user_id=$1
    AND route_key='POST /api/v1/integrations/write' AND request_id=$2 AND payload_hash=$3 AND status='CONFIRMED'`,
    [user,p.operationId,hash(JSON.stringify(input))]);
  if(!row?.response_ref)return null;
  const checked=workspaceEvidence.safeParse(JSON.parse(row.response_ref));
  if(!checked.success||("fileId" in input&&checked.data.fileId!==input.fileId))return null;
  return {operationId:p.operationId,...checked.data};
}

/** Reconcile only previously attempted writes with exact provider identities.
 * Readbacks bind to the accepted identity and exact approved payload.
 * Legacy events without the binding stay uncertain. No second write is issued.
 */
async function recoverBoundWorkspaceReceipt(rt:Runtime,pool:AuthPool,user:string,p:PreparedTool,env:Record<string,string|undefined>){
  if(p.spec.kind!=="workspace_write"||!p.approval||!missionToolsEnabled(env)||!missionWriteEnabled(p.spec.input,env))return null;
  const {input}=p.spec;
  const {sessionSecret,appOrigin,ownerGoogleSub,oauthEncryptionKeys}=rt.config;
  if(!sessionSecret||!ownerGoogleSub)return null;
  const sessionId=p.approval.sessionId;
  try{
    const scope={userId:user,sessionId,secret:sessionSecret};
    if(input.action==="github.createIssue"){
      const checked=await reconcileAcceptedWorkspaceWrite(pool,scope,p.operationId,input,async()=>{throw Error("WORKSPACE_CONFIG");},env);
      return checked.state==="CONFIRMED"?verifyWorkspaceReceipt(pool,user,p):null;
    }
    const service=oauthServices.parse(input.action.split(".")[0]);
    const cfg=settings(service,appOrigin,oauthEncryptionKeys);
    if(!cfg)return null;
    const oauth=grant(pool,user,ownerGoogleSub,sessionId,sessionSecret,cfg);
    const access=()=>oauth.access("write");
    const outcome=input.action==="drive.createText"?
      await reconcileDriveCreate(pool,scope,p.operationId,input,access):
      input.action==="calendar.create"?await reconcileBoundCalendarCreate(pool,scope,p.operationId,input,access):
      input.action==="gmail.send"?await reconcileBoundGmailSend(pool,scope,p.operationId,input,access):
      await reconcileAcceptedWorkspaceWrite(pool,scope,p.operationId,input,access,env);
    return outcome.state==="CONFIRMED"?verifyWorkspaceReceipt(pool,user,p):null;
  }catch{
    // Unavailable consent/provider or missing local evidence cannot clear uncertainty.
    return null;
  }
}

async function verifyArtifactReceipt(pool:AuthPool,user:string,task:string,p:PreparedTool){
  if(p.spec.kind!=="artifact")return null;
  let value=p.value;
  const sources=preparedArtifactSources(p);
  if(sources){
    const {rows:[scope]}=await pool.query<{project_id:string|null}>(`SELECT t.project_id FROM tasks t WHERE t.user_id=$1 AND t.id=$2
      AND (t.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=t.user_id AND p.id=t.project_id AND p.status='ACTIVE'))`,[user,task]);
    if(!scope)return null;
    value=await readMissionArtifactDrafts(pool,{user_id:user,id:task,project_id:scope.project_id},sources,p.spec.format);
  }
  const input=submission.parse({id:p.operationId,taskRef:task,name:p.spec.name,kind:p.spec.format,source:"generate",value});
  const submissionSha256=hash(JSON.stringify(input));
  const {rows:[bound]}=await pool.query<{project_id:string|null}>("SELECT a.project_id FROM artifacts a JOIN tasks t ON t.user_id=a.user_id AND t.id=a.task_id AND t.project_id IS NOT DISTINCT FROM a.project_id WHERE a.user_id=$1 AND a.id=$2 AND a.task_id=$3 AND a.kind=$4 AND a.status='READY'",
    [user,p.operationId,task,"F07:"+p.spec.format+":"+submissionSha256]);
  if(!bound)return null;
  const found=await readPrivate(pool,user,p.operationId,bound.project_id);
  if(!found||found.entry.id!==p.operationId||found.entry.taskRef!==task||found.entry.kind!==p.spec.format||
    found.entry.name!==p.spec.name||createHash("sha256").update(found.bytes).digest("hex")!==found.entry.sha256)return null;
  // Reconstruct this from the same checked sources in live and recovery
  // paths. Checkpoint/result hashes now bind ordered inputs to the artifact
  // without publishing private child IDs or duplicating source text.
  if(!sources)return found.entry;
  const assembly={schemaVersion:1,format:p.spec.format,submissionSha256,artifactSha256:found.entry.sha256,
    parts:sources.map((source,index)=>({part:index+1,sha256:source.sha256,bytes:source.bytes}))};
  return {...found.entry,assembly};

}
async function verifyImageReceipt(pool:AuthPool,user:string,task:string,p:PreparedTool){
  if(p.spec.kind!=="image")return null;
  const {rows:[bound]}=await pool.query<{project_id:string|null;sha256:string}>(`SELECT a.project_id,v.sha256 FROM artifacts a
    JOIN tasks t ON t.user_id=a.user_id AND t.id=a.task_id AND t.project_id IS NOT DISTINCT FROM a.project_id
    JOIN artifact_versions v ON v.user_id=a.user_id AND v.artifact_id=a.id AND v.id=a.current_version_id AND v.status='READY'
    JOIN operations o ON o.user_id=a.user_id AND o.task_id=t.id AND o.id=a.id AND o.params_hash=$4
    WHERE a.user_id=$1 AND a.task_id=$2 AND a.id=$3 AND a.status='READY'
      AND a.kind IN ('F07:png:'||v.sha256,'F07:jpeg:'||v.sha256)
      AND EXISTS(SELECT 1 FROM audit_events e WHERE e.user_id=a.user_id AND e.resource_id=a.id AND e.event_type='CAPABILITY_RECONCILED' AND e.safe_metadata->>'receiptHash'=v.sha256)`,
    [user,task,p.operationId,missionToolHash(p)]);
  if(!bound)return null;
  const found=await readPrivate(pool,user,p.operationId,bound.project_id);
  return found&&found.entry.taskRef===task&&found.entry.sha256===bound.sha256&&
    ((found.entry.kind==="png"&&found.entry.name===p.spec.nameStem+".png")||(found.entry.kind==="jpeg"&&found.entry.name===p.spec.nameStem+".jpg"))?found.entry:null;
}
function costAccuracy(p:PreparedTool):"ESTIMATED"|"REPORTED"|"VERIFIED"{
  return p.spec.kind==="image"?"ESTIMATED":p.spec.kind==="runner"?"REPORTED":"VERIFIED";
}
/** A wake is only a hint. All payloads, approval, owner and budget come from SQL. */
export async function executeMissionTool(rt:Runtime,user:string,wake:MissionToolWake,env:Record<string,string|undefined>=process.env,
  deps:{runnerTransport?:RunnerTransport}={}){
  const pool=rt.authPool;if(!pool||!missionToolsEnabled(env))return false;
  const task=wake.taskId,c=await claim(pool,user,wake);if(!c)return false;
  const p=prepared(c.input_ref),paramsHash=missionToolHash(p),tool={id:effectKind(p.spec),paramsHash};
  const journal=netlifyIndependentJournal(),controls=new PostgresControls(pool,rt.config.budget),dispatch=new DurableDispatch(pool,journal,undefined,tool);
  const lease={worker:c.worker,taskFence:c.fence,stepFence:c.step_fence};
  let reservationId:string|undefined,quoteAmount:number|undefined,acceptedRunnerJobId:string|undefined,authorized=false,stored=false;
  const runnerTransport=p.spec.kind==="runner"?
    deps.runnerTransport??createNetlifyWorkerTransport(env,p.spec.request.model)??undefined:undefined;
  const missionDeadline=c.deadline_at?.getTime()??Infinity;
  try{
    const runnerDispatch=p.spec.kind==="runner"?runnerDispatchAvailability(rt,env,runnerTransport):null;
    if(runnerDispatch&&!await isRunnerEnabled(pool,user))throw Error("RUNNER_OFF");
    if(runnerDispatch&&!runnerDispatch.runner)throw Error(runnerDispatch.reason);
    if(missionDeadline<=Date.now())throw Error("MISSION_DEADLINE_EXPIRED");
    const quote=preflight(p,env);quoteAmount=quote;
    if(p.spec.kind==="image"&&(p.spec.slot!==rt.config.modelImageId||(rt.config.budget.enforceLimits!==false&&quote>rt.config.budget.missionLimitMicrousd)))throw Error("IMAGE_DISABLED");
    const hold=await controls.reserve({userId:user,operationId:p.operationId,attemptNo:1,quote,pricingVersion,expectedEpoch:c.epoch,lease});
    reservationId=hold.id;
    const ref={userId:user,operationId:p.operationId,attemptNo:1,reservationId};
    await journal.appendIntent({operationId:p.operationId,attemptNo:1,maxCostMicrousd:quote,recordedAt:Date.now(),metadata:{reservationId,pricingVersion}});
    const authorize=async()=>{
      if(!missionToolsEnabled(env))return false;
      authorized=await dispatch.authorize(ref,lease,quote,pricingVersion,db=>live(db,c,p),(db,approvalId)=>consumeMissionApproval(db,c,p,approvalId,ref.attemptNo,quote));return authorized;
    };
    let value:unknown;let actualMicrousd=p.spec.kind==="image"?p.spec.ceiling:0;
    let proofKind:"PRIVATE_ARTIFACT_DIGEST"|"AUTHENTICATED_WORKSPACE_RECEIPT"|undefined;
    await dispatchRegisteredTool({toolId:tool.id,schemaVersion:toolSchemaVersion,args:p.spec},{userId:user,taskId:task,channel:"MISSION_STEP"},{
    "mission.artifact":async()=>{
        if(p.spec.kind!=="artifact")throw Error("MISSION_TOOL_SCOPE");
        if(!await authorize())throw Error("MISSION_TOOL_DENIED");
        const sources=preparedArtifactSources(p);
        const draftValue=sources
          ? await readMissionArtifactDrafts(pool,{user_id:user,id:task,project_id:c.project_id??null},sources,p.spec.format)
          : p.value;
        const input=submission.parse({id:p.operationId,taskRef:task,name:p.spec.name,kind:p.spec.format,source:"generate",value:draftValue});
        const advanced=await advanceMissionArtifactProduction(pool,user,input,c.project_id??null,{
          async assert(db){if(!await live(db,c,p,true))throw Error("MISSION_TOOL_FENCE_LOST");},
          async creditCheckpoint(){/* the mission journal owns the single reservation */}
        });
        if(advanced.status!=="DONE")throw Error("ARTIFACT_PRODUCTION_PENDING");
        const entry=advanced.entry;
        const verified=await verifyArtifactReceipt(pool,user,task,p);
        if(!verified||verified.sha256!==entry.sha256)throw Error("ARTIFACT_PROOF");
        value=verified;proofKind="PRIVATE_ARTIFACT_DIGEST";
    },
    "mission.image":async()=>{
        if(p.spec.kind!=="image")throw Error("MISSION_TOOL_SCOPE");
        const slot=composeImageSlot(rt,env,c.project_id??null);
        if(!slot||slot.approvedSlot!==p.spec.slot||!p.approval)throw Error("IMAGE_DISABLED");
        if(!await authorize())throw Error("MISSION_TOOL_DENIED");
        if(!await live(pool,c,p,true)||preflight(p,env)!==quote)throw Error("MISSION_TOOL_DENIED");
        const deadline=Math.min(p.approval.expiresAt,missionDeadline,Date.now()+90000);
        if(deadline<=Date.now())throw Error("MISSION_DEADLINE_EXPIRED");
        const bytes=await renderImage({kind:"image",owner:user,operation:p.operationId,deadline,ceiling:quote,slot:p.spec.slot,prompt:p.spec.prompt,...(p.spec.original?{original:p.spec.original}:{})},slot,AbortSignal.timeout(Math.max(1,deadline-Date.now())));
        actualMicrousd=slot.estimatedCostMicrousd?.(p.operationId)??quote;
        const entry=await persistImageArtifact(pool,user,{id:p.operationId,taskRef:task,nameStem:p.spec.nameStem,bytes,projectId:c.project_id??null});
        const verified=await verifyImageReceipt(pool,user,task,p);
        if(!verified||verified.sha256!==entry.sha256)throw Error("IMAGE_PROOF");
        value=verified;proofKind="PRIVATE_ARTIFACT_DIGEST";
    },
    "mission.workspace_write":async()=>{
        if(p.spec.kind!=="workspace_write")throw Error("MISSION_TOOL_SCOPE");
        if(!await authorize())throw Error("MISSION_TOOL_DENIED");
        const {sessionSecret,appOrigin,ownerGoogleSub,oauthEncryptionKeys}=rt.config;
        if(!sessionSecret||!ownerGoogleSub||!p.approval)throw Error("WORKSPACE_CONFIG");
        const input=p.spec.input;
        const service=input.action==="github.createIssue"?null:oauthServices.parse(input.action.split(".")[0]);
        const cfg=service?settings(service,appOrigin,oauthEncryptionKeys):null;
        if(service&&!cfg)throw Error("WORKSPACE_CONFIG");
        const writeScope={userId:user,sessionId:p.approval.sessionId,secret:sessionSecret};
        const consent=prepareWorkspaceWrite(writeScope,p.spec.input,Date.now(),p.operationId);
        const oauth=cfg?grant(pool,user,ownerGoogleSub,p.approval.sessionId,sessionSecret,cfg):null;
        const result=await executeWorkspaceWrite(pool,writeScope,consent,()=>{if(!oauth)throw Error("WORKSPACE_CONFIG");return oauth.access("write");},()=>live(pool,c,p,true),env);
        if(result?.state!=="CONFIRMED"||!result.receipt)throw Error("WORKSPACE_RECEIPT_UNCONFIRMED");
        const confirmed=await verifyWorkspaceReceipt(pool,user,p);
        if(!confirmed||confirmed.responseHash!==result.receipt.responseHash||confirmed.fileId!==result.receipt.fileId||confirmed.providerRef!==result.receipt.providerRef)throw Error("WORKSPACE_RECEIPT_MISMATCH");
        value=confirmed;proofKind="AUTHENTICATED_WORKSPACE_RECEIPT";
    },
    "mission.runner":async()=>{
        if(p.spec.kind!=="runner")throw Error("MISSION_TOOL_SCOPE");
        // Composition is side-effect free and precedes authorization: an
        // uncomposed runner (homologation flag off, scope unconfigured or
        // no homologated transport bound) refuses before the one-shot
        // approval is consumed, with the historical unavailable code.
        const transport=runnerTransport;
        const adapter=runnerDispatch?.runner;
        if(!adapter||!transport?.readRunCost)throw Error(netlifyRunnerUnavailable);
        if(!await authorize())throw Error("MISSION_TOOL_DENIED");
        // The capability job is rebuilt from the prepared, owner-approved
        // request — never from model output. prepareCodeReview owns the
        // durable capability gate (one-use authorization + reconciliation
        // in audit_events), the run itself, scope verification of the
        // resulting pull request and the review; its value carries the
        // distinct evidence (checks, review, diff hash) the receipt keeps.
        if(!p.approval)throw Error("MISSION_TOOL_DENIED");
        const binding=[user,task,c.step_id,p.operationId,paramsHash] as const;
        const intent="runner:pending:"+p.operationId;
        const run=await prepareCodeReview({kind:"runner",owner:user,operation:p.operationId,
          deadline:Math.min(p.approval.expiresAt,missionDeadline,Date.now()+240_000),...p.spec.request},adapter,new AbortController().signal,{
          beforeStart:async()=>{
            if(!await live(pool,c,p,true))throw Error("MISSION_TOOL_DENIED");
            const {rows:[claimed]}=await pool.query(`UPDATE operations o
              SET provider_ref=$6,version=version+1,updated_at=clock_timestamp()
              FROM tasks t, steps s
              WHERE o.user_id=$1 AND o.task_id=$2 AND o.step_id=$3 AND o.id=$4 AND o.params_hash=$5
              AND o.tool_id='mission.runner' AND o.status='DISPATCHING' AND o.provider_ref IS NULL
              AND EXISTS (SELECT 1 FROM user_settings us WHERE us.user_id=o.user_id AND us.runner_enabled IS TRUE)
              AND t.user_id=o.user_id AND t.id=o.task_id AND s.user_id=o.user_id AND s.task_id=t.id AND s.id=o.step_id
              AND t.status='RUNNING' AND s.status='RUNNING' AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
              AND (t.deadline_at IS NULL OR t.deadline_at>clock_timestamp())
              AND t.lease_owner=$7 AND s.lease_owner=$7 AND t.fence=$8 AND s.fence=$9
              AND t.lease_until>clock_timestamp() AND s.lease_until>clock_timestamp()
              RETURNING o.id`,[...binding,intent,c.worker,c.fence,c.step_fence]);
            if(!claimed)throw Error("RUNNER_CREATE_NOT_CLAIMED");
          },
          onAccepted:async jobId=>{
            // Capture provider evidence even if the lease expired in the
            // network call; this write never advances the task or settles cost.
            const {rows:[saved]}=await pool.query(`UPDATE operations
              SET provider_ref=$7,version=version+1,updated_at=clock_timestamp()
              WHERE user_id=$1 AND task_id=$2 AND step_id=$3 AND id=$4 AND params_hash=$5
              AND tool_id='mission.runner' AND status IN ('DISPATCHING','UNCERTAIN')
              AND provider_ref=$6 RETURNING id`,[...binding,intent,jobId]);
            if(!saved)throw Error("RUNNER_JOB_ID_NOT_PERSISTED");
            acceptedRunnerJobId=jobId;
          },
        });
        const report=await transport.readRunCost(p.operationId,run.pr,AbortSignal.timeout(15_000));
        const reportedCost=verifiedRunnerCostReport(report,p.operationId,run.pr,quote,true);
        actualMicrousd=reportedCost.actualMicrousd;
        value={...run,reportedCost};
    }});
    const receipt=missionToolReceipt.parse({operationId:p.operationId,kind:p.spec.kind,paramsHash,actualMicrousd,value,proofKind});
    const record=staged.parse({receipt,reservationId});
    const manifest=JSON.stringify(record);
    if(Buffer.byteLength(manifest,"utf8")>16000)throw Error("MISSION_RECEIPT_LIMIT");
    stored=await stageLiveReceipt(pool,c,p,manifest);
    if(!stored)throw Error("MISSION_TOOL_FENCE_LOST");
    await journal.appendReceipt({operationId:p.operationId,attemptNo:1,state:"CONFIRMED",recordedAt:Date.now(),metadata:{reservationId,pricingVersion,actualMicrousd,accuracy:costAccuracy(p),resultHash:hash(JSON.stringify(receipt))}});
    await dispatch.settle(ref);
    return project(pool,user,task,c.step_id,record);
  }catch(error){
    // If a checkpoint may have committed, recovery checks SQL and the journal.
    // A provider call is never repeated on a lost response.
    if(stored)return false;
    if(reservationId){
      const ref={userId:user,operationId:p.operationId,attemptNo:1,reservationId};
      if(authorized){
        if(p.spec.kind==="runner"&&acceptedRunnerJobId&&runnerPending(error)&&await parkAcceptedRunner(pool,{
          user,task,step:c.step_id,plan:c.plan_id,operation:p.operationId,paramsHash,jobId:acceptedRunnerJobId,
          taskFence:c.fence,stepFence:c.step_fence,
        },{worker:c.worker,epoch:c.epoch}).catch(()=>false))return false;
        await dispatch.markUncertain(ref).catch(()=>undefined);return false;
      }
      try{await controls.releaseBeforeDispatch(user,reservationId);}catch{return false;}
    }else{
      const {rows}=await pool.query("SELECT id FROM budget_reservations WHERE user_id=$1 AND operation_id=$2",[user,p.operationId]);
      if(rows.length)return false;
      if(error instanceof Error&&error.message==="INSUFFICIENT_BUDGET"&&quoteAmount!==undefined){
        await parkMissionBudget(pool,c,p,quoteAmount);return false;
      }
    }
    await block(pool,c,p.spec.kind==="runner"?error instanceof Error&&["RUNNER_PROVIDER_CAP_UNAVAILABLE","RUNNER_OFF"].includes(error.message)?
      error.message:netlifyRunnerUnavailable:"MISSION_TOOL_REVIEW_REQUIRED");return false;
  }
}
const finishedRunnerJob=z.object({
  state:z.literal("done"),operation:z.string().uuid(),jobId:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/),
  repo:z.string(),branch:z.string(),baseSha:z.string(),pullRequest:z.number().int().positive().safe(),
  actualMicrousd:z.number().int().nonnegative().safe(),
  billingReferenceHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  review:z.enum(["APPROVED","CHANGES_REQUESTED"]),reviewedSha:z.string().regex(/^[a-f0-9]{40}$/),
  resultBranch:z.string().min(1).max(200),
}).strict();
/** Recover only confirmed receipts, otherwise keep ambiguous effects fenced. */
export async function recoverMissionTool(rt:Runtime,user:string,task:string,
  deps:{runnerTransport?:RunnerTransport;env?:Record<string,string|undefined>}={}){
  const pool=rt.authPool;if(!pool)return false;
  const {rows:[row]}=await pool.query<{step_id:string;input_ref:string;plan_id:string;operation_id:string;status:string;provider_ref:string|null;reservation_id:string|null;manifest_ref:string|null;task_fence:number;step_fence:number;worker:string|null;epoch:number;reason_code:string|null;cancel_requested_at:Date|null}>(`
    SELECT s.id AS step_id,s.input_ref,s.plan_version_id AS plan_id,o.id AS operation_id,o.status,o.provider_ref,r.id AS reservation_id,cp.manifest_ref,t.fence AS task_fence,s.fence AS step_fence,t.lease_owner AS worker,c.control_epoch AS epoch,t.reason_code,t.cancel_requested_at
    FROM tasks t JOIN system_controls c ON c.user_id=t.user_id JOIN plan_versions pv ON pv.user_id=t.user_id AND pv.task_id=t.id AND pv.version_no=t.active_plan_version
    JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=pv.id AND s.kind='TOOL' AND s.status IN ('RUNNING','RECONCILING')
    JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id AND o.step_id=s.id
    LEFT JOIN budget_reservations r ON r.user_id=o.user_id AND r.operation_id=o.id AND r.attempt_no=1
    LEFT JOIN checkpoints cp ON cp.user_id=s.user_id AND cp.step_id=s.id AND cp.checkpoint_no=1
    WHERE t.user_id=$1 AND t.id=$2 AND t.authorized_scope=$3::jsonb AND (t.status='RECONCILING' OR (t.status='WAITING_EXTERNAL' AND o.tool_id='mission.runner') OR (t.status='RUNNING' AND t.lease_owner LIKE 'aion-mission-tool-%' AND t.lease_until<=clock_timestamp()))
    LIMIT 1
  `,[user,task,scope]);
  if(!row)return false;
  const p=prepared(row.input_ref),paramsHash=missionToolHash(p),journal=netlifyIndependentJournal(),dispatch=new DurableDispatch(pool,journal,undefined,{id:effectKind(p.spec),paramsHash});
  let manifest=row.manifest_ref;
  // A provider receipt or final artifact can exist even if the outer
  // checkpoint response was lost. Rebuild only from exact immutable evidence.
  if(!manifest&&row.reservation_id&&["DISPATCHING","UNCERTAIN"].includes(row.status)){
    let value:unknown;let actualMicrousd=p.spec.kind==="image"?p.spec.ceiling:0;
    let runnerGate:ReturnType<typeof composeCodeRunner>=null;
    let proofKind:"PRIVATE_ARTIFACT_DIGEST"|"AUTHENTICATED_WORKSPACE_RECEIPT"|undefined;
    if(p.spec.kind==="workspace_write"){
      value=(await verifyWorkspaceReceipt(pool,user,p))??undefined;
      if(value===undefined&&row.operation_id===p.operationId){
        value=(await recoverBoundWorkspaceReceipt(rt,pool,user,p,deps.env??process.env))??undefined;
      }
      if(value!==undefined)proofKind="AUTHENTICATED_WORKSPACE_RECEIPT";
    }else if(p.spec.kind==="artifact"){
      value=(await verifyArtifactReceipt(pool,user,task,p))??undefined;
      // Deterministic local artifact production is the one recoverable effect
      // that may safely continue after dispatch: same artifact ID, source
      // hashes, plan and reservation, not a repeated provider call.
      if(value===undefined&&row.operation_id===p.operationId&&!needsApproval(p.spec)&&missionToolsEnabled(deps.env??process.env)&&artifactFeatureEnabled(deps.env??process.env)){
        const bound=await pool.query<{project_id:string|null}>("SELECT project_id FROM tasks WHERE user_id=$1 AND id=$2",[user,task]);
        if(!bound.rows.length)return false;
        const projectId=bound.rows[0]!.project_id;
        const sources=preparedArtifactSources(p);
        const draftValue=sources?await readMissionArtifactDrafts(pool,{user_id:user,id:task,project_id:projectId},sources,p.spec.format):p.value;
        const input=submission.parse({id:p.operationId,taskRef:task,name:p.spec.name,kind:p.spec.format,source:"generate",value:draftValue});
        if(row.status==="DISPATCHING")await dispatch.markUncertain({userId:user,operationId:p.operationId,attemptNo:1,reservationId:row.reservation_id});
        await advanceMissionArtifactProduction(pool,user,input,projectId,{
          async assert(db){
            await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 AND dispatch_enabled FOR UPDATE",[user]);
            const {rows:[current]}=await db.query(`SELECT o.id FROM tasks t
              JOIN system_controls c ON c.user_id=t.user_id AND c.dispatch_enabled
              JOIN plan_versions pv ON pv.user_id=t.user_id AND pv.task_id=t.id AND pv.version_no=t.active_plan_version
              JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=pv.id
              JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id AND o.step_id=s.id
              JOIN budget_reservations r ON r.user_id=o.user_id AND r.operation_id=o.id
              WHERE t.user_id=$1 AND t.id=$2 AND t.authorized_scope=$3::jsonb AND t.project_id IS NOT DISTINCT FROM $4::uuid
                AND t.status='RECONCILING' AND s.status='RECONCILING' AND o.status='UNCERTAIN'
                AND t.fence=$5 AND s.fence=$6 AND s.id=$7 AND pv.id=$8 AND o.id=$9
                AND o.params_hash=$10 AND o.tool_id='mission.artifact' AND r.id=$11 AND r.status='UNCERTAIN'
                AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
                AND (t.deadline_at IS NULL OR t.deadline_at>clock_timestamp())
              FOR UPDATE OF t,s,o,r`,[user,task,scope,projectId,row.task_fence,row.step_fence,row.step_id,row.plan_id,p.operationId,paramsHash,row.reservation_id]);
            if(!current)throw Error("MISSION_ARTIFACT_RECOVERY_FENCE_LOST");
          },
          async creditCheckpoint(){/* durable artifact checkpoints are the progress receipt */}
        },true);
        value=(await verifyArtifactReceipt(pool,user,task,p))??undefined;
        if(value===undefined)return false;
      }
      if(value!==undefined)proofKind="PRIVATE_ARTIFACT_DIGEST";
    }else if(p.spec.kind==="image"){
      value=(await verifyImageReceipt(pool,user,task,p))??undefined;
      if(value!==undefined)proofKind="PRIVATE_ARTIFACT_DIGEST";
    }
    if(p.spec.kind==="runner"&&row.operation_id===p.operationId&&row.provider_ref){
      const env=deps.env??process.env;
      const transport=deps.runnerTransport??createNetlifyWorkerTransport(env,p.spec.request.model)??undefined;
      if(missionToolsEnabled(env)&&transport?.readRunResult){
        const adapter=composeCodeRunner(rt,env,transport);
        if(adapter){
          const {repo,branch,baseSha,objective,files}=p.spec.request;
          const signal=AbortSignal.timeout(15000);
          const marker="runner:pending:"+p.operationId;
          if(row.provider_ref===marker&&transport.recoverAcceptedRun&&p.approval?.approvalId){
            const accepted=await transport.recoverAcceptedRun({operation:p.operationId,repo,branch,baseSha,objective,files,ceilingMicrousd:p.spec.request.ceiling,signal});
            if(accepted){
              const jobId=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/).parse(accepted.jobId);
              const {rows:[saved]}=await pool.query(`UPDATE operations
                SET provider_ref=$8,version=version+1,updated_at=clock_timestamp()
                WHERE user_id=$1 AND task_id=$2 AND step_id=$3 AND id=$4 AND params_hash=$5
                AND approval_id=$6 AND provider_ref=$7 AND tool_id='mission.runner'
                AND status IN ('DISPATCHING','UNCERTAIN') RETURNING id`,
                [user,task,row.step_id,p.operationId,paramsHash,p.approval.approvalId,marker,jobId]);
              if(saved)row.provider_ref=jobId;
            }
          }
          let terminalCostOnly=row.reason_code==="RUNNER_STOP_CONFIRMED_COST_PENDING";
          if(!terminalCostOnly&&row.cancel_requested_at&&transport.stopAcceptedRun&&
            /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(row.provider_ref)){
            const jobId=row.provider_ref;
            // Re-read the owner's committed request and exact operation;
            // no network call under SQL locks. The private worker durably
            // deduplicates the stop against this same operation/provider ID.
            const pending=await pool.query(`SELECT o.id FROM tasks t JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id
              WHERE t.user_id=$1 AND t.id=$2 AND t.authorized_scope=$3::jsonb
                AND t.cancel_requested_at IS NOT NULL AND t.reason_code IS DISTINCT FROM 'RUNNER_STOP_CONFIRMED_COST_PENDING'
                AND o.id=$4 AND o.step_id=$5 AND o.provider_ref=$6 AND o.params_hash=$7
                AND o.tool_id='mission.runner' AND o.status IN ('DISPATCHING','UNCERTAIN')`,
              [user,task,scope,p.operationId,row.step_id,jobId,paramsHash]);
            if(!pending.rows.length)return false;
            if(row.status==="DISPATCHING")await dispatch.markUncertain({userId:user,operationId:p.operationId,attemptNo:1,reservationId:row.reservation_id});
            const state=await transport.stopAcceptedRun(p.operationId,jobId,signal).catch(error=>{
              if(error instanceof Error&&error.message==="RUNNER_CANCEL_UNCONFIRMED")return null;
              throw error;
            });
            if(state===null)return false;
            if(state!=="done"){
              await tx(pool,async db=>{
                await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[user]);
                const conversationId=await lockMissionConversation(db,user,task);
                const {rows:[current]}=await db.query<{status:string}>(`SELECT t.status FROM tasks t
                  JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id
                  WHERE t.user_id=$1 AND t.id=$2 AND t.authorized_scope=$3::jsonb
                    AND t.cancel_requested_at IS NOT NULL AND t.reason_code IS DISTINCT FROM 'RUNNER_STOP_CONFIRMED_COST_PENDING'
                    AND o.id=$4 AND o.step_id=$5 AND o.provider_ref=$6 AND o.params_hash=$7
                    AND o.tool_id='mission.runner' AND o.status IN ('DISPATCHING','UNCERTAIN')
                  FOR UPDATE OF t,o`,[user,task,scope,p.operationId,row.step_id,jobId,paramsHash]);
                if(!current)return;
                await db.query("UPDATE tasks SET reason_code='RUNNER_STOP_CONFIRMED_COST_PENDING',version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[user,task]);
                await event(db,user,task,current.status,current.status,"RUNNER_STOP_"+state.toUpperCase(),p.operationId,conversationId);
              });
              return false;
            }
            // The provider had already finished. Reconcile its usual result
            // and bill; the owner request cannot undo the completed effect.
          }
          const parkObserved=async()=>{
            if(row.provider_ref&&runnerJobId.test(row.provider_ref))
              await parkAcceptedRunner(pool,{user,task,step:row.step_id,plan:row.plan_id,operation:p.operationId,
                paramsHash,jobId:row.provider_ref,taskFence:row.task_fence,stepFence:row.step_fence});
          };
          const result=!terminalCostOnly&&runnerJobId.test(row.provider_ref)?await transport.readRunResult({
            operation:p.operationId,jobId:row.provider_ref,repo,branch,baseSha,signal,
          }).catch(async (error:unknown)=>{
            if(error instanceof Error&&["RUNNER_JOB_NOT_DONE","RUNNER_RESULT_INCOMPLETE"].includes(error.message)&&transport.readTerminalCost){
              terminalCostOnly=true;return null;
            }
            if(runnerPending(error)){await parkObserved();return runnerWaitObserved;}
            if(error instanceof Error&&error.message==="RUNNER_JOB_NOT_DONE")return null;
            throw error;
          }):null;
          if(result===runnerWaitObserved)return false;
          const found=finishedRunnerJob.safeParse(result);
          if(found.success){
            const f=found.data;
            if(f.operation!==p.operationId||f.jobId!==row.provider_ref||f.repo!==repo||f.branch!==branch||f.baseSha!==baseSha)
              throw Error("RUNNER_RECOVERY_SCOPE");
            const reportedCost={operation:f.operation,pullRequest:f.pullRequest,actualMicrousd:f.actualMicrousd,
               ...(f.billingReferenceHash?{billingReferenceHash:f.billingReferenceHash}:{})};
            actualMicrousd=verifiedRunnerCostReport(reportedCost,p.operationId,f.pullRequest,missionApprovalCeiling(p.spec),true).actualMicrousd;
            const verified=await verifyExistingCodeReview({kind:"runner",owner:user,operation:p.operationId,
              deadline:p.approval?.expiresAt??0,...p.spec.request},adapter,f.jobId,f.pullRequest,signal,f.review).catch(async error=>{
              if(error instanceof Error&&error.message==="RUNNER_CHECKS_PENDING"){await parkObserved();return null;}
              throw error;
            });
            if(!verified)return false;
            if(verified.sha!==f.reviewedSha||verified.resultBranch!==f.resultBranch||f.resultBranch===branch)
              throw Error("RUNNER_REVIEW_SCOPE");
            value={...verified,reportedCost};
            runnerGate=adapter;
          }else if(terminalCostOnly&&transport.readTerminalCost&&runnerJobId.test(row.provider_ref)){
            const billed=await transport.readTerminalCost({operation:p.operationId,jobId:row.provider_ref,repo,branch,baseSha,signal})
              .catch(error=>{
                if(error instanceof Error&&["RUNNER_JOB_RUNNING","RUNNER_COST_PENDING"].includes(error.message))return null;
                throw error;
              });
            if(!billed)return false;
            const proof=terminalRunnerCostSchema.parse(billed);
            if(proof.operation!==p.operationId||proof.jobId!==row.provider_ref||proof.repo!==repo||proof.branch!==branch||proof.baseSha!==baseSha)
              throw Error("RUNNER_COST_SCOPE");
            actualMicrousd=proof.actualMicrousd;
            value=proof;
            runnerGate=adapter;
          }
        }
      }
    }
    // A missing ID never causes a create. An intent marker permits only
    // the authenticated read of acceptance already persisted by the worker.
    if(value!==undefined){
      const record=staged.parse({reservationId:row.reservation_id,receipt:{operationId:p.operationId,kind:p.spec.kind,paramsHash,actualMicrousd,value,proofKind}});
      manifest=JSON.stringify(record);
      const valid=await tx(pool,async db=>{
        await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[user]);
        const conversationId=await lockMissionConversation(db,user,task);
        const {rows:[current]}=await db.query<{fence:number;provider_ref:string|null;task_status:string}>(`SELECT s.fence,o.provider_ref,t.status AS task_status FROM tasks t
          JOIN plan_versions pv ON pv.user_id=t.user_id AND pv.task_id=t.id AND pv.version_no=t.active_plan_version
          JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=pv.id
          JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id AND o.step_id=s.id
          WHERE t.user_id=$1 AND t.id=$2 AND t.authorized_scope=$3::jsonb AND s.id=$4 AND pv.id=$5 AND o.id=$6 AND o.params_hash=$7
            AND o.status IN ('DISPATCHING','UNCERTAIN') AND s.status IN ('RUNNING','RECONCILING') AND s.fence=$8
            AND (t.status='RECONCILING' OR (t.status='WAITING_EXTERNAL' AND o.tool_id='mission.runner') OR (t.status='RUNNING' AND t.lease_owner LIKE 'aion-mission-tool-%' AND t.lease_until<=clock_timestamp()))
          FOR UPDATE OF t,s,o`,[user,task,scope,row.step_id,row.plan_id,p.operationId,paramsHash,row.step_fence]);
        if(!current||(runnerGate&&current.provider_ref!==row.provider_ref))return false;
        if(current.task_status==="WAITING_EXTERNAL"){
          if(!runnerGate)return false;
          await db.query("UPDATE tasks SET status='RECONCILING',reason_code='RUNNER_RESULT_RECONCILING',version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[user,task]);
          await event(db,user,task,"WAITING_EXTERNAL","RECONCILING","RUNNER_RESULT_RECONCILING",p.operationId,conversationId);
        }
        const inserted=await db.query("INSERT INTO checkpoints(user_id,task_id,step_id,plan_version_id,fence,checkpoint_no,manifest_ref) VALUES($1,$2,$3,$4,$5,1,$6) ON CONFLICT(step_id,checkpoint_no) DO NOTHING RETURNING id",[user,task,row.step_id,row.plan_id,row.step_fence,manifest]);
        if(runnerGate&&inserted.rows.length===1)
          await runnerGate.reconcile(p.operationId,hash(JSON.stringify(record.receipt.value)),db);
        const {rows:[saved]}=await db.query<{manifest_ref:string}>("SELECT manifest_ref FROM checkpoints WHERE user_id=$1 AND task_id=$2 AND step_id=$3 AND checkpoint_no=1",[user,task,row.step_id]);
        if(!saved||saved.manifest_ref!==manifest)throw Error("MISSION_TOOL_RECOVERY_CONFLICT");
        return true;
      });
      if(!valid)return false;
    }
  }
  if(manifest&&row.reservation_id){
    const record=staged.parse(JSON.parse(manifest)),receipt=record.receipt;
    if(receipt.kind!==p.spec.kind||row.operation_id!==p.operationId||record.reservationId!==row.reservation_id||receipt.paramsHash!==paramsHash||receipt.operationId!==p.operationId)throw Error("MISSION_TOOL_RECOVERY_SCOPE");
    if(p.spec.kind==="runner"){
      const terminal=terminalRunnerCostSchema.safeParse(receipt.value);
      if(terminal.success){
        const v=terminal.data;
        if(v.operation!==p.operationId||v.jobId!==row.provider_ref||v.repo!==p.spec.request.repo||
          v.branch!==p.spec.request.branch||v.baseSha!==p.spec.request.baseSha||v.actualMicrousd!==receipt.actualMicrousd)
          throw Error("RUNNER_COST_UNCONFIRMED");
      }else{
      const v=z.object({pr:z.number().int().positive().safe(),jobId:z.string().optional(),reportedCost:z.unknown()}).safeParse(receipt.value);
      if(!v.success||(row.provider_ref!==null&&v.data.jobId!==row.provider_ref)||verifiedRunnerCostReport(v.data.reportedCost,p.operationId,v.data.pr,missionApprovalCeiling(p.spec),true).actualMicrousd!==receipt.actualMicrousd)
        throw Error("RUNNER_COST_UNCONFIRMED");
      }
    }
    const metadata={reservationId:record.reservationId,pricingVersion,actualMicrousd:receipt.actualMicrousd,accuracy:costAccuracy(p),resultHash:hash(JSON.stringify(receipt))};
    const prior=await journal.getReceipt(p.operationId,1);
    if(prior?.state==="UNCERTAIN")await journal.appendLateReceipt({operationId:p.operationId,attemptNo:1,recordedAt:Date.now(),...metadata});
    else await journal.appendReceipt({operationId:p.operationId,attemptNo:1,state:"CONFIRMED",recordedAt:Date.now(),metadata});
    await dispatch.settle({userId:user,operationId:p.operationId,attemptNo:1,reservationId:record.reservationId});
    return project(pool,user,task,row.step_id,record);
  }
  if(row.reservation_id&&["DISPATCHING","UNCERTAIN"].includes(row.status)){
    if(row.status==="DISPATCHING")await dispatch.markUncertain({userId:user,operationId:p.operationId,attemptNo:1,reservationId:row.reservation_id});
    return false;
  }
  if(row.worker&&["PREPARED","NOT_EXECUTED"].includes(row.status)){
    if(row.reservation_id)await new PostgresControls(pool,rt.config.budget).releaseBeforeDispatch(user,row.reservation_id);
    await block(pool,{id:task,user_id:user,step_id:row.step_id,plan_id:row.plan_id,input_ref:row.input_ref,fence:row.task_fence,step_fence:row.step_fence,worker:row.worker,epoch:row.epoch},"MISSION_TOOL_INTERRUPTED");return true;
  }
  return false;
}
export async function verifiedMissionToolText(db:AuthClient,user:string,task:string,raw:string){
  const receipt=missionToolReceipt.parse(JSON.parse(raw));
  const {rows:[row]}=await db.query<{manifest_ref:string}>(`
    SELECT cp.manifest_ref FROM operations o JOIN budget_reservations r ON r.user_id=o.user_id AND r.operation_id=o.id AND r.status='SETTLED'
    JOIN checkpoints cp ON cp.user_id=o.user_id AND cp.step_id=o.step_id AND cp.task_id=o.task_id
    WHERE o.user_id=$1 AND o.task_id=$2 AND o.id=$3 AND o.params_hash=$4 AND o.status='CONFIRMED'
  `,[user,task,receipt.operationId,receipt.paramsHash]);
  if(!row||JSON.stringify(staged.parse(JSON.parse(row.manifest_ref)).receipt)!==JSON.stringify(receipt))throw Error("MISSION_TOOL_RECEIPT_INTEGRITY");
  return JSON.stringify(receipt);
}
