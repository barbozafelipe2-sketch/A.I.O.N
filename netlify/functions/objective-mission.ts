import type {Config} from "@netlify/functions";
import {z} from "zod";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {hasRecentReauth,verifyCsrfToken} from "../../src/server/auth/session.js";
import {readProjectJson} from "../../src/server/projects/project-json.js";
import {createObjectiveMission,InvalidObjectiveMission,resumeObjectiveMission} from "../../src/server/missions/objective-missions.js";
import {chatAuditPlan,internalObjectiveNames,internalObjectiveDefinitions,internalObjectiveScopes} from "../../src/server/missions/chat-audit-contract.js";
import {objectiveLaneEnabled} from "../../src/server/queue/shared-queue-config.js";

const base="/api/v1/missions/objectives";
const command=z.object({clientRequestId:z.string().uuid(),conversationId:z.string().uuid(),
  objective:z.enum(internalObjectiveNames),approve:z.literal(true)}).strict();

export default safeHandler(base,async req=>{
  const id=newRequestId(),url=new URL(req.url);
  const deny=(status:number,code:string)=>fail(status,code,"Objective mission unavailable",status>=500,id);
  if(!objectiveLaneEnabled(process.env.APP_ENV??"",process.env))return deny(404,"NOT_FOUND");
  const auth=await requireSession(req,id);if("response" in auth)return auth.response;
  const {rt,principal,session}=auth.authed;
  if(!rt.authPool||!rt.config.sessionSecret)return deny(503,"MISSION_STORAGE_UNAVAILABLE");
  if(url.search)return deny(400,"INVALID_QUERY");
  if(req.method==="GET"&&url.pathname===base){
    return ok({objectives:internalObjectiveNames.map(objective=>{
      const entry=internalObjectiveDefinitions[objective];
      return {objective,title:entry.title,description:entry.description,
        requiresApproval:true,externalEffects:false,estimatedCostMicrousd:0};
    })},id);
  }
  if(req.method==="GET"&&url.pathname.startsWith(base+"/")){
    const target=z.string().uuid().safeParse(url.pathname.slice(base.length+1));
    if(!target.success)return deny(404,"NOT_FOUND");
    const {rows:[scope]}=await rt.authPool.query(
      "SELECT id FROM tasks WHERE id=$1 AND user_id=$2 AND kind='MISSION' AND project_id IS NULL AND authorized_scope=ANY($3::jsonb[])",
      [target.data,principal.userId,internalObjectiveScopes.map(scope=>JSON.stringify(scope))]);
    if(!scope)return deny(404,"NOT_FOUND");
    const result=await resumeObjectiveMission(rt.authPool,principal.userId,target.data);
    return result?ok(result,id):deny(404,"NOT_FOUND");
  }
  if(url.pathname!==base||req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  if(req.headers.get("origin")!==url.origin||!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))return deny(403,"CSRF_INVALID");
  if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
  let raw:unknown;try{raw=await readProjectJson(req);}catch(e){return e instanceof Error&&e.message==="BODY_LIMIT"?deny(413,"BODY_LIMIT"):deny(400,"INVALID_MISSION");}
  const parsed=command.safeParse(raw);if(!parsed.success)return deny(400,"INVALID_MISSION");
  try{
    const registration=internalObjectiveDefinitions[parsed.data.objective];
    const result=await createObjectiveMission(rt.authPool,principal.userId,{
      clientRequestId:parsed.data.clientRequestId,title:registration.title,
      objective:registration.description,
      acceptance:[...registration.criteria],plan:chatAuditPlan
    },{kind:registration.scope.objectiveExecutor,conversationId:parsed.data.conversationId});
    return result?ok({taskId:result},id):deny(409,"MISSION_CONFLICT");
  }catch(e){if(e instanceof InvalidObjectiveMission)return deny(400,"INVALID_MISSION");throw e;}
});
export const config:Config={path:["/api/v1/missions/objectives","/api/v1/missions/objectives/:id"]};
