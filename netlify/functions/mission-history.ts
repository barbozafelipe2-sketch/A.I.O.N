import type {Config} from "@netlify/functions";
import {z} from "zod";
import {verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {createHistoryMission,InvalidMission,readHistoryMission} from "../../src/server/missions/history.js";

export default safeHandler("/api/v1/missions",async req=>{
  const requestId=newRequestId();
  const deny=(status:number,code:string)=>fail(status,code,"Mission request rejected",status>=500,requestId);
  const path=new URL(req.url).pathname;
  const detail=/^\/api\/v1\/missions\/([^/]+)\/history-status$/.exec(path);
  if(path!=="/api/v1/missions" && !z.string().uuid().safeParse(detail?.[1]).success) return deny(404,"NOT_FOUND");
  if(req.method!==(detail?"GET":"POST")) return deny(405,"METHOD_NOT_ALLOWED");
  const auth=await requireSession(req,requestId);
  if("response" in auth) return auth.response;
  const {rt,session,principal}=auth.authed;
  if(!rt.authPool || !rt.config.sessionSecret) return deny(503,"DEPENDENCY_UNAVAILABLE");
  if(detail){
    const result=await readHistoryMission(rt.authPool,principal.userId,detail[1]!);
    return result?ok(result,requestId):deny(404,"NOT_FOUND");
  }
  if(!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token"))) return deny(403,"CSRF_INVALID");
  try{
    const taskId=await createHistoryMission(rt.authPool,principal.userId,await req.json().catch(()=>null));
    return taskId?ok({taskId},requestId):deny(409,"MISSION_CONFLICT");
  }catch(e){
    if(e instanceof InvalidMission) return deny(400,"INVALID_MISSION");
    throw e;
  }
});
export const config:Config={path:["/api/v1/missions","/api/v1/missions/:id/history-status"]};
