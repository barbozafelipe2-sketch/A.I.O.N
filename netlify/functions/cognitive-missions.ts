import {netlifyRunnerUnavailable} from "../../src/server/coding/netlify-runner.js";
import {approveMissionTool,missionToolsEnabled} from "../../src/server/missions/mission-tool-runtime.js";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {hasRecentReauth,verifyCsrfToken,REAUTH_WINDOW_MS} from "../../src/server/auth/session.js";
import {readProjectJson} from "../../src/server/projects/project-json.js";
import {cognitiveMissionEnabled,cognitiveMissionScope,cognitiveMissionView,createCognitiveMission,freeMissionRequest} from "../../src/server/missions/cognitive-mission.js";
import {paidExecutionEnabled} from "../../src/server/queue/platform-executor.js";
import {publishHostedQueue} from "../../src/server/queue/hosted-queue.js";
import {sharedCoreDispatchEnabled} from "../../src/server/queue/core-dispatch.js";
const base="/api/v1/missions/cognitive";
export default safeHandler(base,async req=>{
  const rid=newRequestId(),url=new URL(req.url),deny=(status:number,code:string)=>fail(status,code,"Cognitive mission unavailable",status>=500,rid);
  if(!cognitiveMissionEnabled()||url.search)return deny(404,"NOT_FOUND");
  const auth=await requireSession(req,rid);if("response" in auth)return auth.response;
  const {rt,principal,session}=auth.authed,pool=rt.authPool,user=principal.userId;
  if(!pool||!rt.config.sessionSecret)return deny(503,"MISSION_STORAGE_UNAVAILABLE");
  const match=/^\/api\/v1\/missions\/cognitive\/([0-9a-f-]{36})(\/cancel|\/approve-tool)?$/i.exec(url.pathname);
  const target=z.string().uuid().safeParse(match?.[1]);
  if(req.method==="GET"&&target.success&&!match?.[2]){
    const view=await cognitiveMissionView(pool,user,target.data);
    return view?ok(view,rid,{"cache-control":"private, no-store"}):deny(404,"NOT_FOUND");
  }
  if(req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  if(req.headers.get("origin")!==rt.config.appOrigin||!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))return deny(403,"CSRF_INVALID");
  if(target.success&&match?.[2]==="/approve-tool"){
    if(!missionToolsEnabled()||!hasRecentReauth(session,Date.now())||session.reauthenticatedAt===null)return deny(403,"REAUTH_REQUIRED");
    const approval=z.object({stepId:z.string().uuid(),paramsHash:z.string().regex(/^[a-f0-9]{64}$/),approve:z.literal(true)}).strict();
    let raw:unknown;try{raw=await readProjectJson(req);}catch{return deny(400,"INVALID_APPROVAL");}
    const data=approval.safeParse(raw);if(!data.success)return deny(400,"INVALID_APPROVAL");
    if(!await approveMissionTool(pool,user,target.data,data.data.stepId,data.data.paramsHash,session.id,session.reauthenticatedAt+REAUTH_WINDOW_MS))return deny(409,"APPROVAL_SCOPE_CHANGED");
    await publishHostedQueue(rt,user).catch(()=>undefined);return ok({taskId:target.data,approved:true},rid);
  }
  if(target.success&&match?.[2]==="/cancel"){
    const db=await pool.connect();
    try{
      await db.query("BEGIN");
      await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[user]);
      const {rows:[before]}=await db.query<{status:string}>("SELECT status FROM tasks WHERE user_id=$1 AND id=$2 AND kind='MISSION' AND authorized_scope=$3::jsonb AND status IN ('QUEUED','WAITING_APPROVAL','RUNNING','RECONCILING') FOR UPDATE",[user,target.data,JSON.stringify(cognitiveMissionScope)]);
      const {rows:[parent]}=before?await db.query<{id:string;status:string}>("UPDATE tasks SET cancel_requested_at=clock_timestamp(),status=CASE WHEN status IN ('RUNNING','RECONCILING') THEN status ELSE 'CANCELLED' END,reason_code='OWNER_CANCELLED',version=version+1 WHERE user_id=$1 AND id=$2 RETURNING id,status",[user,target.data]):{rows:[]};
      if(!parent){await db.query("ROLLBACK");return deny(409,"MISSION_NOT_ACTIVE");}
      await db.query("UPDATE tasks SET cancel_requested_at=clock_timestamp(),status='CANCELLED',version=version+1 WHERE user_id=$1 AND root_task_id=$2 AND status IN ('QUEUED','WAITING_BUDGET','BLOCKED')",[user,parent.id]);
      await db.query("INSERT INTO task_events(user_id,task_id,event_seq,event_type,from_status,to_status,actor_type,reason_code) SELECT $1,$2,COALESCE(MAX(event_seq),0)+1,'MISSION_TRANSITION',$3,$4,'USER','OWNER_CANCELLED' FROM task_events WHERE user_id=$1 AND task_id=$2",[user,parent.id,before?.status??"QUEUED",parent.status]);
      await db.query("COMMIT");return ok({id:parent.id,status:parent.status,cancellationRequested:true},rid);
    }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
  }
  if(url.pathname!==base)return deny(404,"NOT_FOUND");
  if(!paidExecutionEnabled()||!sharedCoreDispatchEnabled(rt.config.appEnv,process.env)||(process.env.AION_HOSTED_CHAT_RECOVERY_ENABLED!=="1"||process.env.AION_ROUTINE_SWEEP_ENABLED!=="1"))return deny(503,"MISSION_EXECUTOR_DISABLED");
  if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
  let raw:unknown;try{raw=await readProjectJson(req,100000);}catch{return deny(400,"INVALID_MISSION");}
  const data=freeMissionRequest.safeParse(raw);if(!data.success)return deny(400,"INVALID_MISSION");
  if(data.data.tools?.some(tool=>tool.kind==="runner"))return deny(503,netlifyRunnerUnavailable);
  if(data.data.tools?.length&&!missionToolsEnabled())return deny(503,"MISSION_TOOLS_DISABLED");
  const id=await createCognitiveMission(pool,user,data.data);if(!id)return deny(409,"MISSION_CONFLICT");
  await publishHostedQueue(rt,user).catch(()=>undefined);
  await publishHostedQueue(rt,user).catch(()=>undefined);
  return ok({taskId:id,status:"QUEUED"},rid);
});
export const config:Config={path:["/api/v1/missions/cognitive","/api/v1/missions/cognitive/:id","/api/v1/missions/cognitive/:id/cancel","/api/v1/missions/cognitive/:id/approve-tool"]};
