import type {Config} from "@netlify/functions";
import {z} from "zod";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {hasRecentReauth,verifyCsrfToken} from "../../src/server/auth/session.js";
import {listActiveSessions,revokeOtherSession} from "../../src/server/auth/session-management.js";

export default safeHandler("/api/v1/auth/sessions",async(req:Request):Promise<Response>=>{
  const requestId=newRequestId();
  if(req.method!=="GET"&&req.method!=="DELETE")return fail(405,"METHOD_NOT_ALLOWED","GET or DELETE required",false,requestId);
  const auth=await requireSession(req,requestId);
  if("response" in auth)return auth.response;
  const {rt,session}=auth.authed;
  if(!rt.authPool)return fail(503,"DEPENDENCY_UNAVAILABLE","durable session management unavailable",true,requestId);
  if(req.method==="GET")return ok(await listActiveSessions(rt.authPool,session),requestId);
  if(!verifyCsrfToken(rt.config.sessionSecret??"",session.id,req.headers.get("x-csrf-token")))
    return fail(403,"CSRF_INVALID","invalid CSRF token",false,requestId);
  if(!hasRecentReauth(session,Date.now()))return fail(403,"REAUTH_REQUIRED","recent authentication required",false,requestId);
  const ids=new URL(req.url).searchParams.getAll("sessionId");
  const parsed=z.string().uuid().safeParse(ids.length===1?ids[0]:null);
  if(!parsed.success)return fail(400,"SCHEMA_INVALID","invalid session",false,requestId);
  try{return ok(await revokeOtherSession(rt.authPool,session,parsed.data),requestId);}
  catch(error){
    const code=error instanceof Error?error.message:"";
    if(code==="SESSION_NOT_FOUND")return fail(404,code,"session not found",false,requestId);
    if(code==="REAUTH_REQUIRED")return fail(403,code,"recent authentication required",false,requestId);
    if(code==="USE_CURRENT_LOGOUT")return fail(409,code,"use the current session logout",false,requestId);
    throw error;
  }
});
export const config:Config={path:"/api/v1/auth/sessions"};
