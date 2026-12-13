import type {Config} from "@netlify/functions";
import {z} from "zod";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {listInternalMissions,readInternalMission} from "../../src/server/queue/internal-mission.js";

export function createMissionProofStatusHttp({enabled=()=>process.env.AION_MISSION_PROOF_STATUS_ENABLED==="1",
  authenticate=requireSession}={}){
  return safeHandler("/api/v1/missions/proof/status",async req=>{
    const requestId=newRequestId();
    const denied=(status:number,code:string)=>fail(status,code,"mission proof status unavailable",status>=500,requestId);
    const url=new URL(req.url);
    const match=/^\/api\/v1\/missions\/([^/]+)\/proof-status$/.exec(url.pathname);
    const collection=url.pathname==="/api/v1/missions/proof-status";
    const parsed=z.string().uuid().safeParse(match?.[1]);
    if(!enabled()||(!collection&&!parsed.success))return denied(404,"NOT_FOUND");
    if(req.method!=="GET")return denied(405,"METHOD_NOT_ALLOWED");
    const auth=await authenticate(req,requestId);
    if("response" in auth)return auth.response;
    if(url.search)return denied(400,"INVALID_QUERY");
    const {rt,principal}=auth.authed;
    if(!rt.authPool)return denied(503,"MISSION_STORAGE_UNAVAILABLE");
    if(collection)return ok({items:await listInternalMissions(rt.authPool,principal.userId)},requestId);
    if(!parsed.success)return denied(404,"NOT_FOUND");
    const read=await readInternalMission(rt.authPool,principal.userId,parsed.data.toLowerCase());
    return read?ok(read,requestId):denied(404,"NOT_FOUND");
  });
}
export default createMissionProofStatusHttp();
export const config:Config={path:["/api/v1/missions/proof-status","/api/v1/missions/:id/proof-status"]};
