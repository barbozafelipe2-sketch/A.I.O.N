import type {Config} from "@netlify/functions";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {inspectDatabaseIsolation} from "../../src/server/auth/db-isolation.js";
/** Owner-only database policy and grant inventory. No data or credentials. */
export default safeHandler("/api/v1/auth/isolation-status",async(req:Request):Promise<Response>=>{
  const requestId=newRequestId();
  if(req.method!=="GET")return fail(405,"METHOD_NOT_ALLOWED","GET required",false,requestId);
  const auth=await requireSession(req,requestId);
  if("response" in auth)return auth.response;
  const {rt}=auth.authed;
  if(!rt.authPool)return fail(503,"DEPENDENCY_UNAVAILABLE","durable database unavailable",true,requestId);
  return ok(await inspectDatabaseIsolation(rt.authPool),requestId);
});
export const config:Config={path:"/api/v1/auth/isolation-status"};
