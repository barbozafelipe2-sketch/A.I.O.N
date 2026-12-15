import type {Config} from "@netlify/functions";
import {z} from "zod";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {hasRecentReauth,verifyCsrfToken} from "../../src/server/auth/session.js";
import {changeMissionBudget,readMissionBudget} from "../../src/server/budget/mission-policy.js";

const update=z.object({missionId:z.string().uuid(),expectedVersion:z.number().int().min(0).max(2147483647),
  limitMicrousd:z.number().int().nonnegative().safe(),
  increaseConsent:z.object({approved:z.literal(true),previousLimitMicrousd:z.number().int().nonnegative().safe()}).strict().optional()}).strict();
const conflicts=new Set(["MISSION_BUDGET_VERSION_CHANGED","MISSION_BUDGET_CLOSED",
  "MISSION_BUDGET_INCREASE_FORBIDDEN","MISSION_BUDGET_INCREASE_NOT_APPROVED","MISSION_BUDGET_COMMITTED"]);

/** Owner-only read and explicit versioned change; no provider call or approval bypass. */
export default safeHandler("/api/v1/budget/mission",async(req:Request):Promise<Response>=>{
  const requestId=newRequestId();
  if(req.method!=="GET"&&req.method!=="PATCH")return fail(405,"METHOD_NOT_ALLOWED","GET or PATCH required",false,requestId);
  const auth=await requireSession(req,requestId);
  if("response" in auth)return auth.response;
  const {rt,principal,session}=auth.authed;
  if(!rt.authPool)return fail(503,"DEPENDENCY_UNAVAILABLE","durable mission budget unavailable",true,requestId);
  const pool=rt.authPool,defaultLimit=rt.config.budget.missionLimitMicrousd;
  try{
    if(req.method==="GET"){
      const ids=new URL(req.url).searchParams.getAll("missionId");
      const parsed=z.string().uuid().safeParse(ids.length===1?ids[0]:null);
      if(!parsed.success)return fail(400,"SCHEMA_INVALID","invalid mission",false,requestId);
      return ok(await readMissionBudget(pool,principal.userId,parsed.data,defaultLimit),requestId);
    }
    if(!verifyCsrfToken(rt.config.sessionSecret??"",session.id,req.headers.get("x-csrf-token")))
      return fail(403,"CSRF_INVALID","invalid CSRF token",false,requestId);
    if(!hasRecentReauth(session,Date.now()))return fail(403,"REAUTH_REQUIRED","recent authentication required",false,requestId);
    // A strict cap is applied before decoding; includes only policy data and optional increase consent.
    const reader=req.body?.getReader();
    if(!reader)return fail(400,"SCHEMA_INVALID","invalid request",false,requestId);
    const parts:Uint8Array[]=[];let bytes=0;
    try{
      for(;;){const item=await reader.read();if(item.done)break;bytes+=item.value.byteLength;
        if(bytes>2048){await reader.cancel();return fail(413,"BODY_TOO_LARGE","request too large",false,requestId);}
        parts.push(item.value);
      }
    }finally{reader.releaseLock();}
    let body:unknown;
    try{body=JSON.parse(Buffer.concat(parts.map(p=>Buffer.from(p))).toString("utf8"));}catch{return fail(400,"SCHEMA_INVALID","invalid request",false,requestId);}
    const parsed=update.safeParse(body);
    if(!parsed.success)return fail(400,"SCHEMA_INVALID","invalid request",false,requestId);
    return ok(await changeMissionBudget(pool,{...parsed.data,userId:principal.userId,session,defaultLimit}),requestId);
  }catch(error){
    const code=error instanceof Error?error.message:"";
    if(code==="MISSION_NOT_FOUND")return fail(404,code,"mission not found",false,requestId);
    if(code==="REAUTH_REQUIRED")return fail(403,code,"recent authentication required",false,requestId);
    if(conflicts.has(code))return fail(409,code,"mission budget change refused",false,requestId);
    throw error;
  }
});
export const config:Config={path:"/api/v1/budget/mission"};
