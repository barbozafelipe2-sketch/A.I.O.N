import {revokeRoutine} from "../../src/server/routines/manage.js";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {hasRecentReauth,verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {setRoutineEnabled} from "../../src/server/routines/claim-due.js";

const body=z.object({expectedVersion:z.number().int().positive().max(2147483647)}).strict();
export const routineControlHandler=(options:{localConditions?:true;localCoalescing?:true}={})=>safeHandler("/api/v1/routines/control",async req=>{
  const requestId=newRequestId();
  const deny=(status:number,code:string)=>fail(status,code,"routine control unavailable",status>=500,requestId);
  if(req.method!=="POST") return deny(405,"METHOD_NOT_ALLOWED");
  const match=/^\/api\/v1\/routines\/([^/]+)\/(enable|disable|revoke)$/.exec(new URL(req.url).pathname);
  const id=z.string().uuid().safeParse(match?.[1]);
  if(!match || !id.success) return deny(404,"NOT_FOUND");
  const auth=await requireSession(req,requestId);
  if("response" in auth) return auth.response;
  const {rt,session,principal}=auth.authed;
  if(!rt.authPool || !rt.config.sessionSecret) return deny(503,"DEPENDENCY_UNAVAILABLE");
  if(!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))
    return deny(403,"CSRF_INVALID");
  const enabled=match[2]==="enable";
  if(enabled && !hasRecentReauth(session,Date.now())) return deny(403,"REAUTH_REQUIRED");
  const parsed=body.safeParse(await req.json().catch(()=>null));
  if(!parsed.success) return deny(400,"SCHEMA_INVALID");
  const result=match[2]==="revoke"?await revokeRoutine(rt.authPool,principal.userId,id.data.toLowerCase(),parsed.data.expectedVersion):await setRoutineEnabled(rt.authPool,principal.userId,id.data.toLowerCase(),parsed.data.expectedVersion,enabled,options);
  return result ? ok(result,requestId) : deny(409,"ROUTINE_UNAVAILABLE");
});
// No routed or hosted caller may opt into private condition or coalescing activation.
export default routineControlHandler();
export const config:Config={path:["/api/v1/routines/:id/enable","/api/v1/routines/:id/disable","/api/v1/routines/:id/revoke"]};
