import {workspaceWriteFeatureEnabled} from "../../src/server/integrations/workspace/hosted-write.js";
import {productionFeature} from "../../src/server/config/production-feature.js";
import type {missionQueueBlockers,missionRunnerBlockers} from "../../src/shared/contracts/mission-catalog.js";
import {artifactFeatureEnabled} from "../../src/server/artifacts/flags.js";
import {missionApprovalCeiling,missionImageQuote} from "../../src/server/missions/mission-tool-contract.js";
import {prepareRunnerOperatorPlan,readRunnerOperatorTarget} from "../../src/server/coding/operator-plan.js";
import {createHmac,timingSafeEqual} from "node:crypto";
import {cognitiveCancelStates,cognitiveMissionHoldTransition} from "../../src/shared/mission-controls.js";
import {runnerDispatchAvailability,netlifyRunnerCapability,netlifyRunnerUnavailable,runnerScopeConfigured} from "../../src/server/coding/netlify-runner.js";
import {createNetlifyWorkerTransport,configuredRunnerModels} from "../../src/server/coding/netlify-worker-transport.js";
import {approveMissionTool,missionToolsEnabled} from "../../src/server/missions/mission-tool-runtime.js";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {hasRecentReauth,verifyCsrfToken,REAUTH_WINDOW_MS} from "../../src/server/auth/session.js";
import {readProjectJson} from "../../src/server/projects/project-json.js";
import {cognitiveMissionEnabled,cognitiveMissionScope,cognitiveMissionView,createCognitiveMission,freeMissionRequest} from "../../src/server/missions/cognitive-mission.js";
import {appendConversationEvent,lockConversation} from "../../src/server/chat/events.js";
import {isRunnerEnabled} from "../../src/server/settings/settings-service.js";
import {paidExecutionEnabled} from "../../src/server/queue/platform-executor.js";
import {publishHostedQueue} from "../../src/server/queue/hosted-queue.js";
import {sharedCoreDispatchEnabled} from "../../src/server/queue/core-dispatch.js";
import {missionSweepEnabled} from "../../src/server/queue/shared-queue-config.js";
import {hostedRecoveryEnabled} from "../../src/server/queue/native-chat-transport.js";
function approvalNonce(secret:string,user:string,session:string,task:string,step:string,paramsHash:string,expiresAt:number){
  return createHmac("sha256",secret).update(JSON.stringify(["AION_MISSION_APPROVAL_V1",user,session,task,step,paramsHash,expiresAt])).digest("hex");
}
function approvalId(nonce:string){
  const h=createHmac("sha256",Buffer.from(nonce,"hex")).update("AION_MISSION_APPROVAL_ID_V1").digest("hex");
  return h.slice(0,8)+"-"+h.slice(8,12)+"-4"+h.slice(13,16)+"-8"+h.slice(17,20)+"-"+h.slice(20,32);
}
const base="/api/v1/missions/cognitive";
export default safeHandler(base,async req=>{
  const rid=newRequestId(),url=new URL(req.url),deny=(status:number,code:string)=>fail(status,code,"Cognitive mission unavailable",status>=500,rid);
  const overview=req.method==="GET"&&url.pathname===base&&url.search==="?overview=1";
  if(!cognitiveMissionEnabled()||(url.search&&!overview))return deny(404,"NOT_FOUND");
  const auth=await requireSession(req,rid);if("response" in auth)return auth.response;
  const {rt,principal,session}=auth.authed,pool=rt.authPool,user=principal.userId;
  if(!pool||!rt.config.sessionSecret)return deny(503,"MISSION_STORAGE_UNAVAILABLE");
  if(overview){
    const {rows:items}=await pool.query(`
      SELECT t.id,t.title,t.status,p.total,p.done,p.running,p.waiting
      FROM tasks t LEFT JOIN LATERAL (
        SELECT count(*)::int AS total,count(*) FILTER (WHERE s.status='DONE')::int AS done,
          count(*) FILTER (WHERE s.status='RUNNING')::int AS running,
          count(*) FILTER (WHERE s.status IN ('WAITING','RECONCILING'))::int AS waiting
        FROM plan_versions v JOIN steps s ON s.user_id=v.user_id AND s.task_id=v.task_id AND s.plan_version_id=v.id
        WHERE v.user_id=t.user_id AND v.task_id=t.id AND v.version_no=t.active_plan_version AND s.status<>'SUPERSEDED'
      ) p ON true
      WHERE t.user_id=$1 AND t.kind='MISSION' AND t.project_id IS NULL AND t.authorized_scope=$2::jsonb
        AND t.status IN ('QUEUED','RUNNING','RECONCILING','WAITING_INPUT','WAITING_APPROVAL','WAITING_BUDGET','WAITING_EXTERNAL','PAUSED','BLOCKED')
      ORDER BY CASE WHEN t.status='RUNNING' THEN 0 WHEN t.status='RECONCILING' THEN 1 ELSE 2 END,t.updated_at DESC,t.id
      LIMIT 12
    `,[user,JSON.stringify(cognitiveMissionScope)]);
    return ok({items},rid,{"cache-control":"private, no-store"});
  }
  const operator=readRunnerOperatorTarget();
  const queueBlockers:z.infer<typeof missionQueueBlockers>[]=[];
  if(!paidExecutionEnabled())queueBlockers.push("PAID_EXECUTOR");
  if(!sharedCoreDispatchEnabled(rt.config.appEnv,process.env))queueBlockers.push("SHARED_QUEUE");
  if(!hostedRecoveryEnabled(process.env))queueBlockers.push("CHAT_RECOVERY");
  if(!missionSweepEnabled(rt.config.appEnv,process.env))queueBlockers.push("ROUTINE_SWEEP");
  const canQueue=queueBlockers.length===0;
  const toolsEnabled=missionToolsEnabled();
  const transport=createNetlifyWorkerTransport()??undefined;
  const runnerTransport=canQueue&&toolsEnabled?transport:undefined;
  const runnerDispatch=runnerDispatchAvailability(rt,process.env,runnerTransport);
  const runner=runnerDispatch.runner;
  const match=/^\/api\/v1\/missions\/cognitive\/([0-9a-f-]{36})(\/cancel|\/approve-tool|\/pause|\/resume)?$/i.exec(url.pathname);
  const target=z.string().uuid().safeParse(match?.[1]);
  const approvalRoute=z.string().uuid().safeParse(/^\/api\/v1\/approvals\/([0-9a-f-]{36})\/decision$/i.exec(url.pathname)?.[1]);
  if(req.method==="GET"&&url.pathname===base){
    const {rows:items}=await pool.query<{id:string;title:string;status:string}>(`SELECT id,title,status FROM tasks
      WHERE user_id=$1 AND kind='MISSION' AND authorized_scope=$2::jsonb ORDER BY updated_at DESC,id DESC LIMIT 20`,
      [user,JSON.stringify(cognitiveMissionScope)]);
    const toolGate=canQueue&&toolsEnabled;
    const preference=await isRunnerEnabled(pool,user);
    const runnerBlockers:z.infer<typeof missionRunnerBlockers>[]=[];
    if(!canQueue)runnerBlockers.push("MISSION_QUEUE");
    if(!toolsEnabled)runnerBlockers.push("MISSION_TOOLS");
    if(!transport?.readRunCost||!transport.readRunResult)runnerBlockers.push("WORKER_TRANSPORT");
    if(!runnerScopeConfigured(process.env))runnerBlockers.push("RUNNER_SCOPE");
    if(!preference)runnerBlockers.push("RUNNER_PREFERENCE");
    const workspaceWrites=toolGate&&workspaceWriteFeatureEnabled();
    const imageQuote=toolGate?missionImageQuote(process.env,rt.config.modelImageId??undefined):null;
    return ok({items,canQueue,queueBlockers,runnerBlockers,runner:runner?undefined:{...netlifyRunnerCapability,reason:runnerDispatch.reason},
      runnerInApp:runner&&preference?{repo:runner.repository,models:configuredRunnerModels(),allowedFiles:[...runner.allowedFiles],maxCeiling:rt.config.budget.enforceLimits===false?null:rt.config.budget.missionLimitMicrousd,initialReserve:Math.max(1,rt.config.budget.missionLimitMicrousd)}:null,recentReauth:hasRecentReauth(session,Date.now()),
      tools:{image:imageQuote&&(rt.config.budget.enforceLimits===false||imageQuote.ceiling<=rt.config.budget.missionLimitMicrousd)?imageQuote:null,artifact:toolGate&&artifactFeatureEnabled(),
        docs:workspaceWrites,
        drive:workspaceWrites,
        sheets:workspaceWrites,
        gmail:workspaceWrites&&productionFeature(process.env,"AION_MISSION_GMAIL_WRITE_ENABLED"),
        calendar:workspaceWrites&&productionFeature(process.env,"AION_MISSION_CALENDAR_WRITE_ENABLED"),
        github:workspaceWrites&&process.env.AION_MISSION_GITHUB_WRITE_ENABLED==="1"}},rid,{"cache-control":"private, no-store"});
  }
  if(req.method==="GET"&&target.success&&!match?.[2]){
    const view=await cognitiveMissionView(pool,user,target.data);
    if(!view)return deny(404,"NOT_FOUND");
    const expiresAt=session.reauthenticatedAt===null?0:session.reauthenticatedAt+REAUTH_WINDOW_MS;
    const secret=rt.config.sessionSecret;
    const steps=view.steps.map(step=>{
      if(!step.approval?.required||expiresAt<=Date.now())return step;
      const kind=step.approval.input.kind;
      if(kind!=="workspace_write"&&kind!=="image"&&!(kind==="runner"&&runner))return step;
      const nonce=approvalNonce(secret,user,session.id,target.data,step.id,step.approval.paramsHash,expiresAt);
      return {...step,approval:{...step.approval,id:approvalId(nonce),version:1,maxCostMicrousd:missionApprovalCeiling(step.approval.input),expiresAt,nonce}};
    });
    return ok({...view,steps},rid,{"cache-control":"private, no-store"});
  }
  if(req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  if(req.headers.get("origin")!==rt.config.appOrigin||!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))return deny(403,"CSRF_INVALID");
  if(url.pathname===base+"/operator-plan"){
    if(!operator)return deny(404,"NOT_FOUND");
    if(!await isRunnerEnabled(pool,user))return deny(409,"RUNNER_OFF");
    if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
    let raw:unknown;try{raw=await readProjectJson(req,65000);}catch{return deny(400,"INVALID_RUNNER_PLAN");}
    const plan=prepareRunnerOperatorPlan(operator,raw);
    if(!plan)return deny(400,"INVALID_RUNNER_PLAN");
    return ok({plan},rid,{"cache-control":"private, no-store"});
  }
  if(approvalRoute.success||(target.success&&match?.[2]==="/approve-tool")){
    if(!missionToolsEnabled()||!hasRecentReauth(session,Date.now())||session.reauthenticatedAt===null)return deny(403,"REAUTH_REQUIRED");
    const binding=z.object({stepId:z.string().uuid(),paramsHash:z.string().regex(/^[a-f0-9]{64}$/),nonce:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
    const canonical=binding.extend({taskId:z.string().uuid(),expectedVersion:z.literal(1),decision:z.enum(["approve","deny"])});
    let raw:unknown;try{raw=await readProjectJson(req);}catch{return deny(400,"INVALID_APPROVAL");}
    const data=approvalRoute.success?canonical.safeParse(raw):binding.extend({approve:z.literal(true)}).safeParse(raw);
    if(!data.success)return deny(400,"INVALID_APPROVAL");
    const taskId="taskId" in data.data?data.data.taskId:target.data;
    const decision="decision" in data.data?data.data.decision:"approve";
    if(!taskId)return deny(400,"INVALID_APPROVAL");
    const expiresAt=session.reauthenticatedAt+REAUTH_WINDOW_MS;
    const expected=approvalNonce(rt.config.sessionSecret,user,session.id,taskId,data.data.stepId,data.data.paramsHash,expiresAt);
    if(!timingSafeEqual(Buffer.from(data.data.nonce,"hex"),Buffer.from(expected,"hex")))return deny(403,"INVALID_APPROVAL_NONCE");
    const ref=approvalId(expected);
    if(approvalRoute.success&&approvalRoute.data!==ref)return deny(403,"INVALID_APPROVAL_NONCE");
    if(!await approveMissionTool(pool,user,taskId,data.data.stepId,data.data.paramsHash,session.id,expiresAt,data.data.nonce,ref,decision))return deny(409,"APPROVAL_SCOPE_CHANGED");
    if(decision==="approve")await publishHostedQueue(rt,user).catch(()=>undefined);
    return ok({taskId,approved:decision==="approve"},rid);
  }
  if(target.success&&(match?.[2]==="/pause"||match?.[2]==="/resume")){
    const pause=match[2]==="/pause",db=await pool.connect();
    let state:string|undefined;
    try{
      await db.query("BEGIN");
      const {rows:[control]}=await db.query<{dispatch_enabled:boolean}>("SELECT dispatch_enabled FROM system_controls WHERE user_id=$1 FOR UPDATE",[user]);
      if(!control||(!pause&&!control.dispatch_enabled)){await db.query("ROLLBACK");return deny(409,"MISSION_NOT_RESUMABLE");}
      const {rows:[linked]}=await db.query<{conversation_id:string}>(`SELECT conversation_id FROM tasks
        WHERE user_id=$1 AND id=$2 AND kind='MISSION' AND authorized_scope=$3::jsonb
          AND jsonb_typeof(acceptance->'chatOrigin')='object'`,[user,target.data,JSON.stringify(cognitiveMissionScope)]);
      const eventConversation=linked&&await lockConversation(db,user,linked.conversation_id)?linked.conversation_id:null;
      const {rows:[task]}=await db.query<{status:string;reason_code:string|null;in_flight:boolean;pause_requested_at:Date|null;expired:boolean}>(`
        SELECT t.status,t.reason_code,t.pause_requested_at,COALESCE(t.deadline_at<=clock_timestamp(),false) AS expired,
          (t.lease_owner IS NOT NULL OR EXISTS(SELECT 1 FROM tasks child WHERE child.user_id=t.user_id AND child.root_task_id=t.id AND child.status IN ('RUNNING','RECONCILING'))
            OR EXISTS(SELECT 1 FROM operations o WHERE o.user_id=t.user_id AND o.task_id=t.id AND o.status IN ('DISPATCHING','UNCERTAIN'))
            OR t.status IN ('RUNNING','WAITING_EXTERNAL','RECONCILING')) AS in_flight
        FROM tasks t WHERE t.user_id=$1 AND t.id=$2 AND t.kind='MISSION'
          AND t.authorized_scope=$3::jsonb AND t.cancel_requested_at IS NULL
        FOR UPDATE OF t`,[user,target.data,JSON.stringify(cognitiveMissionScope)]);
      const transition=task?cognitiveMissionHoldTransition(pause?"pause":"resume",task.status,task.reason_code):null;
      const drain=!!(pause&&task?.in_flight&&(transition||["RUNNING","RECONCILING","WAITING_EXTERNAL"].includes(task.status)));
      if(!task||(!drain&&(!transition||task.in_flight||(!pause&&task.expired)))){
        await db.query("ROLLBACK");return deny(409,pause?"MISSION_NOT_PAUSABLE":"MISSION_NOT_RESUMABLE");
      }
      if(drain&&task.pause_requested_at){
        await db.query("COMMIT");return ok({id:target.data,status:task.status,pauseRequested:true},rid);
      }
      state=drain?task.status:transition!.status;
      const reason=drain?"OWNER_PAUSE_REQUESTED":transition!.reason;
      const {rows:[changed]}=drain
        ?await db.query<{version:number}>("UPDATE tasks SET reason_code=$3,pause_requested_at=clock_timestamp(),updated_at=clock_timestamp(),version=version+1 WHERE user_id=$1 AND id=$2 RETURNING version",[user,target.data,reason])
        :await db.query<{version:number}>("UPDATE tasks SET status=$3,reason_code=$4,pause_requested_at=CASE WHEN $5 THEN clock_timestamp() ELSE NULL END,available_at=clock_timestamp(),updated_at=clock_timestamp(),fence=fence+1,version=version+1 WHERE user_id=$1 AND id=$2 RETURNING version",[user,target.data,state,reason,pause]);
      if(!changed)throw Error("MISSION_UPDATE_MISSING");
      await db.query("INSERT INTO task_events(user_id,task_id,event_seq,event_type,from_status,to_status,actor_type,reason_code) SELECT $1,$2,COALESCE(MAX(event_seq),0)+1,'MISSION_TRANSITION',$3,$4,'USER',$5 FROM task_events WHERE user_id=$1 AND task_id=$2",[user,target.data,task.status,state,reason]);
      if(eventConversation)await appendConversationEvent(db,{userId:user,conversationId:eventConversation,
        eventType:"TASK_MISSION_UPDATED",entityId:target.data,entityVersion:changed.version});
      await db.query("COMMIT");
    }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
    if(!pause&&state==="QUEUED")await publishHostedQueue(rt,user).catch(()=>undefined);
    return ok({id:target.data,status:state,pauseRequested:pause&&state!=="PAUSED"},rid);
  }
  if(target.success&&match?.[2]==="/cancel"){
    const db=await pool.connect();
    try{
      await db.query("BEGIN");
      await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[user]);
      const {rows:[linked]}=await db.query<{conversation_id:string}>(`SELECT conversation_id FROM tasks
        WHERE user_id=$1 AND id=$2 AND kind='MISSION' AND authorized_scope=$3::jsonb
          AND jsonb_typeof(acceptance->'chatOrigin')='object'`,[user,target.data,JSON.stringify(cognitiveMissionScope)]);
      const eventConversation=linked&&await lockConversation(db,user,linked.conversation_id)?linked.conversation_id:null;
      const {rows:[before]}=await db.query<{status:string}>(`SELECT t.status FROM tasks t WHERE t.user_id=$1 AND t.id=$2 AND t.kind='MISSION' AND t.authorized_scope=$3::jsonb
        AND t.cancel_requested_at IS NULL AND t.status=ANY($4::varchar[])
        AND (t.status NOT IN ('BLOCKED','PARTIAL') OR NOT EXISTS(SELECT 1 FROM operations o JOIN tasks owned
          ON owned.user_id=o.user_id AND owned.id=o.task_id WHERE o.user_id=t.user_id
          AND (owned.id=t.id OR owned.root_task_id=t.id) AND (o.status IN ('DISPATCHING','UNCERTAIN')
            OR EXISTS(SELECT 1 FROM budget_reservations r WHERE r.user_id=o.user_id AND r.operation_id=o.id AND r.status IN ('HELD','UNCERTAIN')))))
        FOR UPDATE OF t`,[user,target.data,JSON.stringify(cognitiveMissionScope),cognitiveCancelStates]);
      const {rows:[parent]}=before?await db.query<{id:string;status:string;version:number}>("UPDATE tasks SET cancel_requested_at=clock_timestamp(),status=CASE WHEN status IN ('RUNNING','RECONCILING','WAITING_EXTERNAL') THEN status ELSE 'CANCELLED' END,reason_code='OWNER_CANCELLED',version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2 RETURNING id,status,version",[user,target.data]):{rows:[]};
      if(!parent){
        const {rows:[prior]}=await db.query<{id:string;status:string}>(`SELECT id,status FROM tasks
          WHERE user_id=$1 AND id=$2 AND kind='MISSION' AND authorized_scope=$3::jsonb
            AND cancel_requested_at IS NOT NULL`,[user,target.data,JSON.stringify(cognitiveMissionScope)]);
        await db.query("ROLLBACK");
        if(prior)return ok({id:prior.id,status:prior.status,cancellationRequested:true},rid);
        return deny(409,"MISSION_NOT_ACTIVE");
      }
      await db.query(`UPDATE tasks child SET cancel_requested_at=COALESCE(child.cancel_requested_at,clock_timestamp()),
        status=CASE WHEN child.status IN ('RUNNING','RECONCILING') THEN child.status WHEN EXISTS(
          SELECT 1 FROM operations o WHERE o.user_id=child.user_id AND o.task_id=child.id AND
          (o.status IN ('DISPATCHING','UNCERTAIN') OR EXISTS(SELECT 1 FROM budget_reservations r
            WHERE r.user_id=o.user_id AND r.operation_id=o.id AND r.status IN ('HELD','UNCERTAIN'))))
          THEN 'RECONCILING' ELSE 'CANCELLED' END,version=child.version+1,updated_at=clock_timestamp()
        WHERE child.user_id=$1 AND child.root_task_id=$2 AND child.kind='CHAT'
          AND child.status IN ('QUEUED','WAITING_BUDGET','BLOCKED','RUNNING','RECONCILING')`,[user,parent.id]);
      await db.query("INSERT INTO task_events(user_id,task_id,event_seq,event_type,from_status,to_status,actor_type,reason_code) SELECT $1,$2,COALESCE(MAX(event_seq),0)+1,'MISSION_TRANSITION',$3,$4,'USER','OWNER_CANCELLED' FROM task_events WHERE user_id=$1 AND task_id=$2",[user,parent.id,before?.status??"QUEUED",parent.status]);
      if(eventConversation)await appendConversationEvent(db,{userId:user,conversationId:eventConversation,
        eventType:"TASK_MISSION_UPDATED",entityId:target.data,entityVersion:parent.version});
      await db.query("COMMIT");return ok({id:parent.id,status:parent.status,cancellationRequested:true},rid);
    }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
  }
  if(url.pathname!==base)return deny(404,"NOT_FOUND");
  if(!canQueue)return deny(503,"MISSION_EXECUTOR_DISABLED");
  if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
  let raw:unknown;try{raw=await readProjectJson(req,393216);}catch{return deny(400,"INVALID_MISSION");}
  const data=freeMissionRequest.safeParse(raw);if(!data.success)return deny(400,"INVALID_MISSION");
  // Admission alone dispatches nothing: planning, exact owner approval,
  // the durable capability gate and composition still gate every run.
  for(const tool of data.data.tools??[]){
    if(tool.kind!=="runner")continue;
    if(!await isRunnerEnabled(pool,user))return deny(409,"RUNNER_OFF");
    if(!runner)return fail(503,runnerDispatch.reason??netlifyRunnerUnavailable,"Netlify Agent Runner is not available for new paid in-app dispatch",false,rid);
    const request=tool.request;
    if(!request.model||!configuredRunnerModels().includes(request.model))return deny(400,"RUNNER_MODEL_REQUIRED");
    if(request.repo!==runner.repository||request.ceiling<=0||(rt.config.budget.enforceLimits!==false&&request.ceiling>rt.config.budget.missionLimitMicrousd)||
      !request.actions.includes("open-pr")||new Set(request.files).size!==request.files.length||
      !request.files.every(file=>runner.allowedFiles.has(file)))return deny(400,"RUNNER_SCOPE_INVALID");
  }
  if(data.data.tools?.length&&!missionToolsEnabled())return deny(503,"MISSION_TOOLS_DISABLED");
  const id=await createCognitiveMission(pool,user,raw);if(!id)return deny(409,"MISSION_CONFLICT");
  await publishHostedQueue(rt,user).catch(()=>undefined);
  return ok({taskId:id,status:"QUEUED"},rid);
});
export const config:Config={path:["/api/v1/missions/cognitive","/api/v1/missions/cognitive/operator-plan","/api/v1/missions/cognitive/:id","/api/v1/missions/cognitive/:id/cancel","/api/v1/missions/cognitive/:id/pause","/api/v1/missions/cognitive/:id/resume","/api/v1/missions/cognitive/:id/approve-tool","/api/v1/approvals/:approvalId/decision"]};
