import type {Config} from "@netlify/functions";
import {z} from "zod";
import {hasRecentReauth,verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {requestManual} from "../../src/server/routines/claim-due.js";
import {occurrencePage} from "../../src/server/routines/occurrences.js";
import {routineLaneEnabled} from "../../src/server/queue/shared-queue-config.js";

const uuid=z.string().uuid().toLowerCase();
const body=z.object({clientRequestId:uuid,expectedVersion:z.number().int().positive().max(2147483647)}).strict();

export default safeHandler("/api/v1/routines/occurrences",async req=>{
  const requestId=newRequestId();
  const deny=(status:number,code:string)=>fail(status,code,"Routine unavailable",status>=500,requestId);
  const url=new URL(req.url);
  const match=/^\/api\/v1\/routines\/([^/]+)\/(occurrences|run-now)$/.exec(url.pathname);
  const id=uuid.safeParse(match?.[1]);
  if(!match||!id.success)return deny(404,"NOT_FOUND");
  const read=match[2]==="occurrences";
  if(req.method!==(read?"GET":"POST"))return deny(405,"METHOD_NOT_ALLOWED");
  const auth=await requireSession(req,requestId);
  if("response" in auth)return auth.response;
  const {principal,rt,session}=auth.authed;
  if(!rt.authPool)return deny(503,"STORAGE_UNAVAILABLE");
  if(read){
    const cursor=uuid.nullable().safeParse(url.searchParams.get("before"));
    if(!cursor.success || url.searchParams.getAll("before").length>1)return deny(400,"INVALID_CURSOR");
    return ok(await occurrencePage(rt.authPool,principal.userId,id.data,cursor.data),requestId);
  }
  if(!rt.config.sessionSecret || !verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))
    return deny(403,"CSRF_INVALID");
  if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
  const input=body.safeParse(await req.json().catch(()=>null));
  if(!input.success)return deny(400,"INVALID_REQUEST");
  if(!routineLaneEnabled(rt.config.appEnv,process.env))
    return deny(503,"WORKER_DISABLED");
  const result=await requestManual(rt.authPool,principal.userId,id.data,input.data.clientRequestId,input.data.expectedVersion);
  return result?ok(result,requestId):deny(409,"ROUTINE_CONFLICT");
});
export const config:Config={path:["/api/v1/routines/:id/run-now","/api/v1/routines/:id/occurrences"]};
