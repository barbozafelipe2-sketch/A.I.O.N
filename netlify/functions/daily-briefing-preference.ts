import type {Config} from "@netlify/functions";
import {z} from "zod";
import {hasRecentReauth,verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {readDailyBriefingPreference,setDailyBriefingPreference} from "../../src/server/operations/daily-briefing-delivery.js";

async function readPreference(req:Request):Promise<{overflow:boolean;text:string}>{
  const reader=req.body?.getReader();
  if(!reader)return {overflow:false,text:""};
  const decoder=new TextDecoder("utf-8",{fatal:true});
  let bytes=0,text="";
  try{
    for(;;){
      const part=await reader.read();
      if(part.done)break;
      bytes+=part.value.byteLength;
      if(bytes>256){
        await reader.cancel().catch(()=>undefined);
        return {overflow:true,text:""};
      }
      text+=decoder.decode(part.value,{stream:true});
    }
    return {overflow:false,text:text+decoder.decode()};
  }finally{reader.releaseLock();}
}

export default safeHandler("/api/v1/preferences/daily-briefing",async req=>{
  const requestId=newRequestId();
  const deny=(status:number,code:string)=>fail(status,code,"Daily briefing unavailable",status>=500,requestId);
  if(req.method!=="GET"&&req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  const auth=await requireSession(req,requestId);
  if("response" in auth)return auth.response;
  const {rt,principal,session}=auth.authed;
  if(!rt.authPool||!rt.config.sessionSecret)return deny(503,"DEPENDENCY_UNAVAILABLE");
  const available=process.env.AION_DAILY_BRIEFING_ENABLED==="1"&&process.env.AION_ROUTINE_SWEEP_ENABLED==="1";
  if(req.method==="GET")return ok({available,enabled:await readDailyBriefingPreference(rt.authPool,principal.userId)},requestId);
  if(!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token")))return deny(403,"CSRF_INVALID");
  let body:unknown;
  try{
    const read=await readPreference(req);
    if(read.overflow)return deny(413,"PAYLOAD_TOO_LARGE");
    body=JSON.parse(read.text);
  }catch{return deny(400,"SCHEMA_INVALID");}
  const parsed=z.object({enabled:z.boolean()}).strict().safeParse(body);
  if(!parsed.success)return deny(400,"SCHEMA_INVALID");
  const {enabled}=parsed.data;
  if(enabled&&!available)return deny(503,"FEATURE_DISABLED");
  if(enabled&&!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
  if(!await setDailyBriefingPreference(rt.authPool,principal.userId,enabled))return deny(409,"OWNER_UNAVAILABLE");
  return ok({available,enabled},requestId);
});
export const config:Config={path:"/api/v1/preferences/daily-briefing"};
