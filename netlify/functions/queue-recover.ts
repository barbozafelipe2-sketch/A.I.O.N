import type {Config} from "@netlify/functions";
import {safeHandler,requireSession,newRequestId,fail,ok} from "../../src/server/http/handler.js";
import {verifyCsrfToken} from "../../src/server/auth/session.js";
import {handleHostedEvent,} from "../../src/server/queue/hosted-queue.js";
import {platformExecutorEnabled} from "../../src/server/queue/platform-executor.js";
export default safeHandler("/api/v1/chat/queue/recover",async(req:Request)=>{
  const requestId=newRequestId();
  if(req.method!=="POST")return fail(405,"METHOD_NOT_ALLOWED","POST required",false,requestId);
  const auth=await requireSession(req,requestId);if("response" in auth)return auth.response;
  const {rt,session}=auth.authed;
  if(!verifyCsrfToken(rt.config.sessionSecret??"",session.id,req.headers.get("x-csrf-token")))return fail(403,"CSRF_INVALID","invalid CSRF token",false,requestId);
  if(!platformExecutorEnabled())return fail(503,"EXECUTOR_DISABLED","executor not homologated",false,requestId);
  const outcome=await handleHostedEvent("aion.chat.recover.v1",{});
  return ok({outcome},requestId);
});
export const config:Config={path:"/api/v1/chat/queue/recover"};
