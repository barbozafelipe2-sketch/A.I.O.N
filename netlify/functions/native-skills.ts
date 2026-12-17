import {nativeSkillRouteEnabled} from "../../src/server/skills/catalog-flags.js";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {hasRecentReauth,verifyCsrfToken} from "../../src/server/auth/session.js";
import {readProjectJson} from "../../src/server/projects/project-json.js";
import {changeTaskSkill,describeTaskSkill,readApprovedMissionStatus} from "../../src/server/skills/native-runtime.js";
const path="/api/v1/skills/task-management";
const version=z.number().int().nonnegative().max(2147483646);
const command=z.discriminatedUnion("action",[
  z.object({action:z.literal("APPROVE"),expectedVersion:version,reviewed:z.literal(true),
    sourceSha256:z.string().regex(/^[a-f0-9]{64}$/),handlerVersion:z.literal("aion.native.task-status.v1")}).strict(),
  z.object({action:z.literal("REVOKE"),expectedVersion:version}).strict(),
  z.object({action:z.literal("READ_STATUS"),expectedVersion:version.min(1),requestId:z.string().uuid(),taskId:z.string().uuid()}).strict(),
]);

export default safeHandler(path,async req=>{
  const id=newRequestId(),url=new URL(req.url);
  const deny=(status:number,code:string)=>fail(status,code,"Native skill unavailable",status>=500,id);
  if(url.pathname!==path||!nativeSkillRouteEnabled(req.method))return deny(404,"NOT_FOUND");
  const auth=await requireSession(req,id);if("response" in auth)return auth.response;
  const {rt,principal,session}=auth.authed;
  if(!rt.authPool||!rt.config.sessionSecret)return deny(503,"SKILL_STORAGE_UNAVAILABLE");
  if(url.search)return deny(400,"INVALID_QUERY");
  if(req.method==="GET")return ok(await describeTaskSkill(rt.authPool,principal.userId),id,{"cache-control":"private, no-store"});
  if(req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  if(req.headers.get("origin")!==rt.config.appOrigin||!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))return deny(403,"CSRF_INVALID");
  if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
  let raw:unknown;
  try{raw=await readProjectJson(req);}
  catch(e){return e instanceof Error&&e.message==="BODY_LIMIT"?deny(413,"BODY_LIMIT"):deny(400,"SKILL_COMMAND_INVALID");}
  const input=command.safeParse(raw);if(!input.success)return deny(400,"SKILL_COMMAND_INVALID");
  if(input.data.action==="READ_STATUS"){
    const {requestId,taskId,expectedVersion}=input.data;
    const result=await readApprovedMissionStatus(rt.authPool,principal.userId,session.id,{requestId,taskId,expectedVersion});
    if(result.kind==="OK")return ok({receipt:result.receipt,replayed:result.replayed},id,{"cache-control":"private, no-store"});
    return deny(result.kind==="NOT_FOUND"?404:result.kind==="RATE_LIMIT"?429:result.kind==="UNAVAILABLE"?503:409,result.kind);
  }
  const changed=await changeTaskSkill(rt.authPool,principal.userId,input.data);
  return changed?ok(changed,id,{"cache-control":"private, no-store"}):deny(409,"SKILL_REVIEW_CHANGED");
});
export const config:Config={path:"/api/v1/skills/task-management"};
