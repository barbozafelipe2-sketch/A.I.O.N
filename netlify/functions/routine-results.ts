import type {Config} from "@netlify/functions";
import {z} from "zod";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {readHistoryResults} from "../../src/server/routines/vigia.js";

export default safeHandler("/api/v1/routines/:id/results",async req=>{
  const requestId=newRequestId();
  if(req.method!=="GET") return fail(405,"METHOD_NOT_ALLOWED","GET required",false,requestId);
  const match=/^\/api\/v1\/routines\/([^/]+)\/results$/.exec(new URL(req.url).pathname);
  const id=z.string().uuid().safeParse(match?.[1]);
  if(!id.success) return fail(404,"NOT_FOUND","Not found",false,requestId);
  const auth=await requireSession(req,requestId);
  if("response" in auth) return auth.response;
  const {rt,principal}=auth.authed;
  if(!rt.authPool) return fail(503,"DEPENDENCY_UNAVAILABLE","Storage unavailable",true,requestId);
  return ok({items:await readHistoryResults(rt.authPool,principal.userId,id.data)},requestId);
});
export const config:Config={path:"/api/v1/routines/:id/results"};
