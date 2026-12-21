import type {Config} from "@netlify/functions";
import {z} from "zod";
import {verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {controlHistoryMission,listHistoryMissions,createHistoryMission,InvalidMission,readHistoryMission} from "../../src/server/missions/history.js";

import type {BrainAdapter} from "../../src/server/models/brain-adapter.js";
import {proposeOrder,objectives} from "../../src/server/missions/planner.js";
import {historyLaneEnabled} from "../../src/server/queue/shared-queue-config.js";

export function missionHandler(planner?:{brain:BrainAdapter;slot:string}){
return safeHandler("/api/v1/missions",async req=>{
  const requestId=newRequestId();
  const deny=(status:number,code:string)=>fail(status,code,"Mission request rejected",status>=500,requestId);
  const path=new URL(req.url).pathname;
  const detail=/^\/api\/v1\/missions\/([^/]+)\/(history-status|control)$/.exec(path);
  if(path!=="/api/v1/missions" && !z.string().uuid().safeParse(detail?.[1]).success) return deny(404,"NOT_FOUND");
  const control=detail?.[2]==="control";
  if(req.method!=="POST" && req.method!=="GET" || (detail && req.method!==(control?"POST":"GET"))) return deny(405,"METHOD_NOT_ALLOWED");
  const auth=await requireSession(req,requestId);
  if("response" in auth) return auth.response;
  const {rt,session,principal}=auth.authed;
  if(!rt.authPool || !rt.config.sessionSecret) return deny(503,"DEPENDENCY_UNAVAILABLE");
  if(!detail && req.method==="GET") return ok({items:await listHistoryMissions(rt.authPool,principal.userId),
    workerEnabled:historyLaneEnabled(rt.config.appEnv,process.env)},requestId);
  if(detail && !control){
    const result=await readHistoryMission(rt.authPool,principal.userId,detail[1]!);
    return result?ok(result,requestId):deny(404,"NOT_FOUND");
  }
  if(!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token"))) return deny(403,"CSRF_INVALID");
  try{
    const body=await req.json().catch(()=>null);
    if(control && detail){
      const state=await controlHistoryMission(rt.authPool,principal.userId,detail[1]!,body);
      return state?ok(state,requestId):deny(409,"MISSION_CONFLICT");
    }
    const goal=z.object({objective:z.enum(objectives)}).safeParse(body);
    const order=planner && goal.success?await proposeOrder(planner.brain,planner.slot,requestId,goal.data.objective):"TOTAL_FIRST";
    const taskId=await createHistoryMission(rt.authPool,principal.userId,body,order);
    return taskId?ok({taskId},requestId):deny(409,"MISSION_CONFLICT");
  }catch(e){
    if(e instanceof InvalidMission) return deny(400,"INVALID_MISSION");
    throw e;
  }
});
}
export default missionHandler();
export const config:Config={path:["/api/v1/missions","/api/v1/missions/:id/history-status","/api/v1/missions/:id/control"]};
