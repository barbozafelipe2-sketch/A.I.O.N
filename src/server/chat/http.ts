import {productionFeature} from "../config/production-feature.js";
import {resetAccountChat} from "./account-chat-reset.js";
import {chatMissionRoutingEnabled} from "./mission-capabilities.js";
import {toolManifestSummary} from "../tools/manifest.js";
import {capabilityDiagnostics} from "../capabilities/diagnostics.js";
import type {PinnedChatModel} from "../../shared/contracts/chat-model-selection.js";
import {manualChatReadyModes,manualChatSelectionRequired,readManualChatModelConfig} from "../queue/manual-chat-model-config.js";
import {accountChatNativeConfigIssue} from "../queue/platform-executor-config.js";
import {nativeChatSearchConfig,publicPageEnabled} from "../queue/approved-external-read.js";
import {projectsEnabled} from "../projects/capabilities.js";
import {projectChatEnabled} from "./project-execution.js";
import {publicChatTaskReason} from "./public-task-reason.js";
import {lookupOwner,type AuthPool} from "../auth/identity.js";
import { createHmac } from "node:crypto";
import { verifyCsrfToken,hasRecentReauth,REAUTH_WINDOW_MS } from "../auth/session.js";
import {externalChatReadsEnabled} from "../queue/approved-external-read.js";
import {settings as workspaceSettings,storedWorkspaceConsent} from "../integrations/workspace/oauth.js";
import { fail, jsonResponse, newRequestId, ok, requireSession } from "../http/handler.js";
import { successBody } from "../../shared/contracts/api.js";
import {stopChat} from "./stop.js";
import { makeChatAdmission } from "./admission.js";
import {makeChatRevision} from "./revisions.js";
import { makeChatHistory } from "./history.js";
import { readConversationEvents } from "./events.js";
import { readChatSegments } from "./segments.js";
import {chatFileSourcesEnabled,uploadService} from "../storage/upload-http.js";
import {logEvent} from "../observability/log.js";
import {publishHostedQueue} from "../queue/hosted-queue.js";
import {paidExecutionEnabled,ownerChatPilotEnabled,platformExecutorConfigIssue} from "../queue/platform-executor.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function numberParam(params: URLSearchParams, key: string, fallback: number, min: number, max: number) {
  const v = params.get(key);
  if (params.getAll(key).length > 1 || (v !== null && !/^\d{1,10}$/.test(v))) return null;
  const n = v === null ? fallback : Number(v);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

export async function chatHttp(req: Request, waitUntil?: (work:Promise<unknown>)=>void): Promise<Response> {
  const requestId = newRequestId();
  if (req.method !== "GET" && req.method !== "POST") return fail(405,"METHOD_NOT_ALLOWED","GET or POST required",false,requestId);
  const auth = await requireSession(req,requestId);
  if ("response" in auth) return auth.response;
  const {rt,principal,session} = auth.authed;
  const candidatePool = rt.authPool;
  if (!candidatePool || !rt.config.sessionSecret) return fail(503,"DEPENDENCY_UNAVAILABLE","durable chat storage unavailable",true,requestId);
  const pool: AuthPool = candidatePool;
  const userId = principal.userId;
  const url = new URL(req.url);
  const path = url.pathname;
  const projectRaw=url.searchParams.get("projectId");
  if(url.searchParams.getAll("projectId").length>1||(projectRaw!==null&&!uuid.test(projectRaw)))return fail(400,"INVALID_PROJECT","invalid project scope",false,requestId);
  const projectId=projectRaw?.toLowerCase()??null;
  if(req.method==="GET"&&projectId&&(!projectsEnabled()||!(await pool.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE'",[userId,projectId])).rows.length))
    return fail(404,"NOT_FOUND","project unavailable",false,requestId);
  const pilot=ownerChatPilotEnabled()&&!paidExecutionEnabled();
  const manualModels=manualChatSelectionRequired(process.env,pilot);
  const storedTextRequested=!pilot&&productionFeature(process.env,"AION_STORED_TEXT_ENABLED");
  const composerFilesRequested=(!projectId||projectChatEnabled())&&(storedTextRequested||chatFileSourcesEnabled());
  const privateStorageReady=()=>{try{return Boolean(uploadService(rt));}catch{return false;}};
  const readAdmission=async(scope=projectId,db:Pick<AuthPool,"query">=pool)=>{
    if(scope&&(pilot||!projectChatEnabled()))return {state:"PROJECT_CHAT_NOT_ENABLED" as const};
    if(rt.config.appEnv!=="production")return {state:"CHAT_RUNTIME_PENDING" as const,issue:"ENVIRONMENT" as const};
    const issue=(scope===null?accountChatNativeConfigIssue():null)??platformExecutorConfigIssue(rt.config.modelBrainId,process.env,!pilot);
    if(issue)return {state:"CHAT_RUNTIME_PENDING" as const,issue};
    if(!paidExecutionEnabled()&&(!pilot||scope||!await lookupOwner(db,userId,rt.config.ownerGoogleSub??"")))
      return {state:"CHAT_NOT_HOMOLOGATED" as const};
    try{
      const {rows:[control]}=await db.query<{dispatch_enabled:boolean}>(
        "SELECT dispatch_enabled FROM system_controls WHERE user_id=$1",[userId]);
      return {state:control?.dispatch_enabled?"READY" as const:"DISPATCH_PAUSED" as const};
    }catch{return {state:"CHAT_RUNTIME_PENDING" as const,issue:"ACCOUNT_CONTROL_READ" as const};}
  };
  async function readAndReportAdmission(scope=projectId,db:Pick<AuthPool,"query">=pool){
    const decision=await readAdmission(scope,db);
    // A successful history GET can still disable the composer. Log only the
    // enumerated reason and correlation id, never cookie, environment values,
    // owner/project identifiers or message content.
    if(decision.state!=="READY")logEvent({requestId,event:"chat.admission.blocked",route:"/api/v1/chat/messages",
      outcome:decision.state,errorCode:decision.issue??decision.state,method:req.method});
    return decision;
  }
  if (req.method === "POST") {
    if(path==="/api/v1/chat/reset"){
      if(url.search)return fail(400,"INVALID_QUERY","reset is for the account chat only",false,requestId);
      if(req.headers.get("origin")!==rt.config.appOrigin||
        !verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token"))||
        !rt.config.ownerGoogleSub||!await lookupOwner(pool,userId,rt.config.ownerGoogleSub))
        return fail(403,"RESET_NOT_AUTHORIZED","owner confirmation required",false,requestId);
      if(req.headers.get("content-type")?.split(";")[0]!=="application/json")
        return fail(415,"JSON_REQUIRED","explicit archive confirmation required",false,requestId);
      // Consume only the bounded confirmation; do not materialize arbitrary request bodies.
      const reader=req.body?.getReader();
      let input="",complete=false;
      if(reader){
        const decoder=new TextDecoder("utf-8",{fatal:true});
        let bytes=0;
        try{while(true){
          const next=await reader.read();
          if(next.done){input+=decoder.decode();complete=true;break;}
          bytes+=next.value.byteLength;
          if(bytes>64)break;
          input+=decoder.decode(next.value,{stream:true});
        }}catch{/* malformed confirmation */}finally{await reader.cancel().catch(()=>undefined);}
      }
      if(!complete||input!=='{"confirm":"ARCHIVE_ACCOUNT_CHAT"}')
        return fail(400,"RESET_CONFIRMATION_REQUIRED","explicit archive confirmation required",false,requestId);
      return ok(await resetAccountChat(pool,userId),requestId,{"cache-control":"private, no-store"});
    }
    const stop=path.match(/^\/api\/v1\/chat\/messages\/([^/]+)\/stop$/);
    if(stop){
      const taskId=url.searchParams.get("taskId");
      if(!uuid.test(stop[1]!)||!taskId||!uuid.test(taskId)||url.searchParams.getAll("taskId").length!==1)
        return fail(400,"INVALID_CHAT_STOP","invalid chat stop target",false,requestId);
      if(req.headers.get("origin")!==rt.config.appOrigin)
        return fail(403,"ORIGIN_INVALID","invalid origin",false,requestId);
      if(!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))
        return fail(403,"CSRF_INVALID","invalid CSRF token",false,requestId);
      const result=await stopChat(pool,{userId,projectId,messageId:stop[1]!,taskId});
      return result?ok(result,requestId):fail(404,"NOT_FOUND","chat task not found",false,requestId);
    }
    const revision=path.match(/^\/api\/v1\/chat\/messages\/([^/]+)\/(revisions|regenerate)$/);
    if(path!=="/api/v1/chat/messages"&&(!revision||!uuid.test(revision[1]!)))return fail(405,"METHOD_NOT_ALLOWED","GET required",false,requestId);
    if (!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token"))) {
      return fail(403,"CSRF_INVALID","invalid CSRF token",false,requestId);
    }
    const fullExternalSessionBase=!pilot&&externalChatReadsEnabled()&&!projectId&&!revision&&req.headers.get('origin')===rt.config.appOrigin&&hasRecentReauth(session,Date.now())&&session.reauthenticatedAt!==null?{id:session.id,expiresAt:Math.min(session.expiresAt,session.reauthenticatedAt+REAUTH_WINDOW_MS),allowPublicPage:publicPageEnabled(),allowGitHub:process.env.AION_CHAT_PUBLIC_GITHUB_ENABLED!=="0"}:undefined;
    let allowGoogleDocs=false;
    if(fullExternalSessionBase&&rt.config.ownerGoogleSub){
      // A connected document source requires both current provider settings
      // and a usable stored grant. Missing integrations never block chat.
      try{
        if(workspaceSettings("docs",rt.config.appOrigin,rt.config.oauthEncryptionKeys)){
          const {rows:[row]}=await pool.query<{scope_set:unknown}>("SELECT scope_set FROM oauth_credentials WHERE user_id=$1 AND provider='google' AND service='docs' AND subject=$2 AND revoked_at IS NULL",[userId,rt.config.ownerGoogleSub]);
          allowGoogleDocs=storedWorkspaceConsent("docs",row?.scope_set??null)==="APP_FILES";
        }
      }catch{allowGoogleDocs=false;}
    }
    const fullExternalSession=fullExternalSessionBase?{...fullExternalSessionBase,allowGoogleDocs}:undefined;
    const publicExternalSession=!projectId&&!revision&&req.headers.get("origin")===rt.config.appOrigin&&
      (process.env.AION_CHAT_PUBLIC_GITHUB_ENABLED!=="0"||publicPageEnabled())?
      {id:session.id,expiresAt:Math.min(session.expiresAt,Date.now()+10*60_000),nativeSourcesOnly:true,allowPublicPage:publicPageEnabled(),allowGitHub:process.env.AION_CHAT_PUBLIC_GITHUB_ENABLED!=="0"}:undefined;
    const externalReadSession=fullExternalSession??publicExternalSession;
    const nativeSearchSession=!pilot&&!projectId&&!revision&&req.headers.get("origin")===rt.config.appOrigin&&
      !!nativeChatSearchConfig(rt.config.modelBrainId)&&!!rt.config.ownerGoogleSub&&await lookupOwner(pool,userId,rt.config.ownerGoogleSub)
      ?{id:session.id,expiresAt:Math.min(session.expiresAt,Date.now()+10*60_000)}:undefined;
    // No query, user ID, session or credential in observability. Distinguish
    // environment/owner/scope availability from proof of an actual lookup.
    if(!projectId&&!revision)logEvent({requestId,event:"chat.search.admission",outcome:nativeSearchSession?"AVAILABLE":"UNAVAILABLE"});
    const checkNew=async(db:Pick<AuthPool,"query">,scope:string|null)=>{
      const {state}=await readAndReportAdmission(scope,db);
      return state==="READY"?null:state;
    };
    const chatMissionSession=!pilot&&!revision&&chatMissionRoutingEnabled()&&
      req.headers.get("origin")===rt.config.appOrigin&&session.reauthenticatedAt!==null&&hasRecentReauth(session,Date.now())?
      {id:session.id,expiresAt:Math.min(session.expiresAt,session.reauthenticatedAt+REAUTH_WINDOW_MS)}:undefined;
    const deps={pool,externalReadSession,nativeSearchSession,chatMissionSession,checkNew,
      ...(revision||projectId?{expectedProjectId:projectId}:{}),
      plainChatLane:true,nativeAccountChat:true,
      ...(manualModels?{selectedModelAvailable:(model:PinnedChatModel)=>readManualChatModelConfig(model)?.slotVersion??null}:{}),
      allowStoredText:storedTextRequested&&privateStorageReady(),
      allowFileSources:composerFilesRequested&&privateStorageReady(),
      authenticate:async()=>({userId,csrfValid:true})};
    const response=revision?await makeChatRevision(deps)(req,revision[1]!,revision[2]==="revisions"?"EDIT":"REGENERATE"):await makeChatAdmission(deps)(req);
    const data = await response.json() as {code?:string};
    if(response.status===202&&response.headers.get("x-aion-internal-replay")!=="1"){
      const acceptedAt=performance.now();
      const reportWake=(outcome:string)=>logEvent({requestId,event:"chat.wake.publication",outcome,
        durationMs:Math.round(performance.now()-acceptedAt)});
      const publish=publishHostedQueue(rt,userId,process.env,!revision&&!projectId)
        .then(reportWake,()=>reportWake("FAILED"));
      if(waitUntil)waitUntil(publish);else await publish;
    }
    return response.status===202 ? jsonResponse(202,successBody(data,requestId)) :
      fail(response.status,data.code??"ADMISSION_UNAVAILABLE","message not accepted",response.status>=500,requestId);
  }
  if (path === "/api/v1/chat/diagnostics") {
    if(url.search)return fail(400,"INVALID_QUERY","diagnostics does not accept query parameters",false,requestId);
    if(!rt.config.ownerGoogleSub||!await lookupOwner(pool,userId,rt.config.ownerGoogleSub))
      return fail(403,"OWNER_REQUIRED","owner session required",false,requestId);
    const admission=await readAdmission();
    const queue=await pool.query<{queued:boolean;running:boolean;review:boolean;budget:boolean;expiredLease:boolean;confirmedReply:boolean;staleWake:boolean}>(`
      SELECT
        EXISTS(SELECT 1 FROM tasks WHERE user_id=$1 AND kind='CHAT' AND project_id IS NULL AND root_task_id IS NULL AND status='QUEUED') AS queued,
        EXISTS(SELECT 1 FROM tasks WHERE user_id=$1 AND kind='CHAT' AND project_id IS NULL AND root_task_id IS NULL AND status='RUNNING') AS running,
        EXISTS(SELECT 1 FROM tasks WHERE user_id=$1 AND kind='CHAT' AND project_id IS NULL AND root_task_id IS NULL AND status='RECONCILING') AS review,
        EXISTS(SELECT 1 FROM tasks WHERE user_id=$1 AND kind='CHAT' AND project_id IS NULL AND root_task_id IS NULL AND status='WAITING_BUDGET') AS budget,
        EXISTS(SELECT 1 FROM tasks WHERE user_id=$1 AND kind='CHAT' AND project_id IS NULL AND root_task_id IS NULL
          AND status='RUNNING' AND lease_until<=clock_timestamp()) AS "expiredLease",
        EXISTS(SELECT 1 FROM tasks t JOIN messages m ON m.user_id=t.user_id AND m.id=t.result_ref
          AND m.conversation_id=t.conversation_id AND m.reply_to_id=t.source_message_id AND m.project_id IS NULL
          WHERE t.user_id=$1 AND t.kind='CHAT' AND t.project_id IS NULL AND t.root_task_id IS NULL
            AND t.status='COMPLETED' AND m.role='ASSISTANT' AND m.status='COMPLETE') AS "confirmedReply",
        EXISTS(SELECT 1 FROM tasks t JOIN outbox o ON o.user_id=t.user_id AND o.aggregate_id=t.id
          WHERE t.user_id=$1 AND t.kind='CHAT' AND t.project_id IS NULL AND t.root_task_id IS NULL
            AND t.status='QUEUED' AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
            AND o.event_type IN ('CHAT_ACCEPTED','CHAT_WAKE')
            AND t.version=CASE WHEN o.event_type='CHAT_ACCEPTED' THEN 1 ELSE (o.payload->>'expectedVersion')::int END
            AND o.published_at<=clock_timestamp()-interval '3 minutes') AS "staleWake"
    `,[userId]);
    // This probe observes SQL only. An admitted chat does not establish that
    // the model or worker actually completed a live request.
    return ok({database:"REACHABLE",admission:admission.state,diagnostic:admission.issue??null,
      executionMode:paidExecutionEnabled()?"FULL":pilot?"OWNER_PILOT":"DISABLED",
      runtimeEvidence:"NOT_PROBED",capabilities:await capabilityDiagnostics(pool,userId,rt.config.modelBrainId),toolCatalog:toolManifestSummary(),chatQueue:queue.rows[0]},requestId);
  }
  if (path === "/api/v1/chat/messages") {
    const cursorKey = createHmac("sha256",rt.config.sessionSecret).update("aion:chat-cursor:v1").digest();
    const response = await makeChatHistory({db:pool,cursorKey,projectId,authenticate:async()=>({userId})})(req);
    const data = await response.json() as {code?:string};
    if (response.status!==200) return fail(response.status,data.code??"HISTORY_UNAVAILABLE","history unavailable",response.status>=500,requestId);
    const {state:admissionState,issue:admissionDiagnostic}=await readAndReportAdmission();
    const privateUploadsEnabled=(!projectId||projectChatEnabled())&&privateStorageReady();
    return ok({...data,privateUploadsEnabled,...(manualModels?{manualModelModes:manualChatReadyModes()}:{}),admissionEnabled:admissionState==="READY",admissionState,...(admissionDiagnostic?{admissionDiagnostic}:{}),canActivateDispatch:!projectId&&admissionState==="DISPATCH_PAUSED"&&hasRecentReauth(session,Date.now()),publicPageEnabled:!projectId&&publicPageEnabled(),composerFilesEnabled:composerFilesRequested&&privateUploadsEnabled,storedTextEnabled:!projectId&&storedTextRequested&&privateUploadsEnabled},requestId);
  }
  if (path === "/api/v1/chat/events") {
    const after=numberParam(url.searchParams,"after",0,0,2147483647);
    const limit=numberParam(url.searchParams,"limit",50,1,100);
    const conversationId=url.searchParams.get("conversationId");
    if (after===null || limit===null || !conversationId || !uuid.test(conversationId)) return fail(400,"INVALID_PAGE","invalid event cursor",false,requestId);
    const page=await readConversationEvents(pool,{userId,conversationId,after,limit,projectId});
    if(page.kind==="PAGE"){
      // Projection is opt-in so metadata-only callers keep their existing contract.
      if(url.searchParams.get("projection")!=="1")return ok(page,requestId);
      const taskIds=page.events.filter(e=>e.eventType.startsWith("TASK_")).map(e=>e.entityId);
      const messageIds=new Set(page.events.filter(e=>!e.eventType.startsWith("TASK_")).map(e=>e.entityId));
      if(taskIds.length){
        const {rows}=await pool.query<{source_message_id:string|null}>(`
          SELECT DISTINCT t.source_message_id FROM tasks t
          WHERE t.user_id=$1 AND t.conversation_id=$2 AND t.project_id IS NOT DISTINCT FROM $3::uuid
            AND t.id=ANY($4::uuid[]) AND (t.kind='CHAT' OR (t.kind='MISSION' AND EXISTS(
              SELECT 1 FROM tasks origin WHERE origin.kind='CHAT' AND origin.root_task_id IS NULL
                AND origin.user_id=t.user_id AND origin.conversation_id=t.conversation_id
                AND origin.project_id IS NOT DISTINCT FROM t.project_id AND origin.source_message_id=t.source_message_id
                AND origin.acceptance->>'chatMissionTaskId'=t.id::text
                AND t.acceptance->'chatOrigin'->>'taskId'=origin.id::text
            )))
        `,[userId,conversationId,projectId,taskIds]);
        for(const task of rows)if(task.source_message_id)messageIds.add(task.source_message_id);
      }
      const cursorKey=createHmac("sha256",rt.config.sessionSecret).update("aion:chat-cursor:v1").digest();
      const projectionRequest=new Request(new URL("/api/v1/chat/messages",url),{method:"GET"});
      const response=await makeChatHistory({db:pool,cursorKey,projectId,authenticate:async()=>({userId}),
        replay:{conversationId,messageIds:[...messageIds]}})(projectionRequest);
      if(!response.ok)return fail(response.status,"PROJECTION_UNAVAILABLE","event projection unavailable",true,requestId);
      const projection=await response.json() as {messages:unknown[]};
      return ok({...page,messages:projection.messages},requestId);
    }
    return fail(page.kind==="NOT_FOUND"?404:page.kind==="RESYNC"?409:400,page.kind,"event cursor unavailable",false,requestId);
  }
  const message=path.match(/^\/api\/v1\/chat\/messages\/([^/]+)\/(content|segments)$/);
  if(message && uuid.test(message[1]!)) {
    const id=message[1]!;
    if(message[2]==="content") {
      const {rows:[row]}=await pool.query<{content_text:string|null;content_ref:string|null;generation_id:string|null;status:string}>(
        "SELECT content_text,content_ref,generation_id,status FROM messages WHERE user_id=$1 AND id=$2 AND project_id IS NOT DISTINCT FROM $3::uuid AND (project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=messages.user_id AND p.id=messages.project_id AND p.status='ACTIVE'))",[userId,id,projectId]);
      if(!row) return fail(404,"NOT_FOUND","message not found",false,requestId);
      if(row.content_ref!==null) {
        if(!uuid.test(row.content_ref)||!uploadService(rt))return fail(503,"PRIVATE_STORAGE_PENDING","private object reader unavailable",true,requestId);
        if(projectId){
          if(url.searchParams.get("download")==="1"){
            const service=uploadService(rt);if(!service)return fail(503,"PRIVATE_STORAGE_PENDING","private storage unavailable",true,requestId);
            const opened=await service.openProjectText(userId,projectId,row.content_ref);
            return new Response(opened.stream,{headers:{"content-type":"text/plain; charset=utf-8","content-disposition":"attachment; filename=\"project-content.txt\"","cache-control":"private, no-store","x-content-type-options":"nosniff"}});
          }
          return ok({text:null,generationId:row.generation_id,status:row.status,downloadPath:"/api/v1/chat/messages/"+id+"/content?projectId="+projectId+"&download=1"},requestId);
        }
        return ok({text:null,generationId:row.generation_id,status:row.status,downloadPath:"/api/v1/artifacts/"+row.content_ref+"/content"},requestId);
      }
      return ok({text:row.generation_id?null:row.content_text,generationId:row.generation_id,status:row.status},requestId);
    }
    const generationId=url.searchParams.get("generationId");
    const after=numberParam(url.searchParams,"after",0,0,2147483647);
    const limit=numberParam(url.searchParams,"limit",16,1,64);
    if(!generationId || generationId.length>160 || after===null || limit===null) return fail(400,"INVALID_PAGE","invalid segment cursor",false,requestId);
    const result=await readChatSegments(pool,{userId,messageId:id,generationId,after,limit,projectId});
    if(result.kind==="PAGE") return ok(result,requestId);
    return fail(result.kind==="NOT_FOUND"?404:result.kind==="INTEGRITY_UNAVAILABLE"?503:result.kind==="SCOPE_CHANGED"?409:400,result.kind,"segments unavailable",result.kind==="INTEGRITY_UNAVAILABLE",requestId);
  }
  const task=path.match(/^\/api\/v1\/tasks\/([^/]+)$/);
  if(task && uuid.test(task[1]!)) {
    const {rows:[row]}=await pool.query<{id:string;status:string;version:number;reasonCode:string|null;resultRef:string|null;cancelRequested:boolean;costPending:boolean;costSettled:boolean}>(`
      SELECT t.id,t.status,t.version,t.reason_code AS "reasonCode",t.result_ref AS "resultRef",
        t.cancel_requested_at IS NOT NULL AS "cancelRequested",
        EXISTS(SELECT 1 FROM operations o WHERE o.user_id=t.user_id AND o.task_id=t.id AND
          (o.status IN ('DISPATCHING','UNCERTAIN') OR EXISTS(SELECT 1 FROM budget_reservations r
           WHERE r.user_id=o.user_id AND r.operation_id=o.id AND r.status IN ('HELD','UNCERTAIN')))) AS "costPending",
        EXISTS(SELECT 1 FROM operations o JOIN budget_reservations r ON r.user_id=o.user_id AND r.operation_id=o.id
          WHERE o.user_id=t.user_id AND o.task_id=t.id AND r.status='SETTLED') AS "costSettled"
      FROM tasks t WHERE t.user_id=$1 AND t.id=$2 AND t.project_id IS NOT DISTINCT FROM $4::uuid AND t.kind=$3
        AND (t.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=t.user_id AND p.id=t.project_id AND p.status='ACTIVE'))
    `,[userId,task[1],"CHAT",projectId]);
    if(!row)return fail(404,"NOT_FOUND","task not found",false,requestId);
    const {cancelRequested,costPending,costSettled,...known}=row;
    return ok({...known,reasonCode:publicChatTaskReason(row.reasonCode),cancellation:{
      local:row.status==="CANCELLED"?"STOPPED":cancelRequested?"REQUESTED":"NOT_REQUESTED",
      provider:cancelRequested||row.status==="CANCELLED"?"NOT_CONFIRMED":"NOT_REQUESTED",
      cost:costPending?"PENDING":costSettled?"SETTLED":"NO_SETTLEMENT"
    }},requestId);
  }
  return fail(404,"NOT_FOUND","route not found",false,requestId);
}
