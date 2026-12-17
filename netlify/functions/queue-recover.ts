import type {Config} from "@netlify/functions";
import {safeHandler,requireSession,newRequestId,fail,ok} from "../../src/server/http/handler.js";
import {verifyCsrfToken} from "../../src/server/auth/session.js";
import {recoverHeldChatReceipt,recoverHostedChat} from "../../src/server/queue/hosted-queue.js";
import {platformExecutorEnabled,ownerChatPilotEnabled} from "../../src/server/queue/platform-executor.js";
import {lookupOwner} from "../../src/server/auth/identity.js";
export default safeHandler("/api/v1/chat/queue/recover",async(req:Request)=>{
  const requestId=newRequestId();
  if(req.method!=="POST")return fail(405,"METHOD_NOT_ALLOWED","POST required",false,requestId);
  const auth=await requireSession(req,requestId);if("response" in auth)return auth.response;
  const {rt,session,principal}=auth.authed;
  if(!verifyCsrfToken(rt.config.sessionSecret??"",session.id,req.headers.get("x-csrf-token")))return fail(403,"CSRF_INVALID","invalid CSRF token",false,requestId);
  if(!rt.authPool||!rt.config.ownerGoogleSub||!await lookupOwner(rt.authPool,principal.userId,rt.config.ownerGoogleSub))
    return fail(403,"OWNER_REQUIRED","owner session required",false,requestId);
  if(!platformExecutorEnabled()&&!ownerChatPilotEnabled())return fail(503,"EXECUTOR_DISABLED","executor not enabled",false,requestId);
  const scope=new URL(req.url).search;
  if(scope!==""&&scope!=="?scope=held-receipt")return fail(400,"INVALID_QUERY","invalid recovery scope",false,requestId);
  const outcome=scope?await recoverHeldChatReceipt(rt,principal.userId):await recoverHostedChat(rt);
  return ok({outcome},requestId);
});
export const config:Config={path:"/api/v1/chat/queue/recover"};
