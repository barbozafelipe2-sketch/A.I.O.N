import type { Config } from "@netlify/functions";
import { z } from "zod";
import {newRequestId,requireSession,safeHandler,ok,fail} from "../../src/server/http/handler.js";
import {verifyCsrfToken,hasRecentReauth} from "../../src/server/auth/session.js";
import {searchConfig} from "../../src/server/integrations/search/transport.js";
import {execute,executeFromChat,quote,recent,sources,recoverSearch} from "../../src/server/integrations/search/service.js";

import {lookupOwner} from "../../src/server/auth/identity.js";
import {assertPublicSearchQuery} from "../../src/shared/contracts/public-search-tool.js";
import {publicSearchIntent} from "../../src/features/chat/public-search-intent.js";

const query=z.string().min(1).max(4096);
const uuid=z.string().uuid().toLowerCase();
const body=z.discriminatedUnion("action",[
  z.object({action:z.literal("chat-search"),id:uuid,query:query.max(500)}).strict(),
  z.object({action:z.literal("recover"),id:uuid}).strict(),
  z.object({action:z.literal("quote"),query}).strict(),
  z.object({action:z.literal("confirm"),query,id:uuid,expires:z.number().int().safe().positive(),
    signature:z.string().regex(/^[a-f0-9]{64}$/),approve:z.literal(true)}).strict(),
]);
export default safeHandler("/api/v1/public-search",async req=>{
  const rid=newRequestId();
  const deny=(status:number,code:string)=>fail(status,code,"Pesquisa indisponível",false,rid);
  const auth=await requireSession(req,rid);
  if("response" in auth)return auth.response;
  const {rt,principal,session}=auth.authed;
  const pool=rt.authPool,user=principal.userId;
  if(!pool)return deny(503,"STORAGE_UNAVAILABLE");
  const headers={"cache-control":"private, no-store"};
  if(req.method==="GET"){
    const params=new URL(req.url).searchParams;
    const id=params.get("id");
    if(params.has("receipt")){
      const receipt=uuid.safeParse(params.get("receipt"));
      if(!receipt.success||id!==null||params.getAll("receipt").length!==1)return deny(400,"INVALID_INPUT");
      return ok(await recent(pool,user,receipt.data),rid,headers);
    }
    if(id===null)return ok(await recent(pool,user),rid,headers);
    const parsed=uuid.safeParse(id);
    const result=parsed.success?await sources(pool,user,parsed.data):null;
    return result?ok(result,rid,headers):deny(404,"NOT_FOUND");
  }
  if(req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  const secret=rt.config.sessionSecret;
  if(!secret||!verifyCsrfToken(secret,session.id,req.headers.get("x-csrf-token")))return deny(403,"CSRF_INVALID");
  if(req.headers.get("content-type")?.split(";")[0]!=="application/json"||
    Number(req.headers.get("content-length"))>16384)return deny(400,"INVALID_INPUT");
  const parsed=body.safeParse(await req.json().catch(()=>null));
  if(!parsed.success)return deny(400,"INVALID_INPUT");
  if(parsed.data.action==="recover"){
    if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
    return ok({recovered:await recoverSearch(pool,user,parsed.data.id)},rid,headers);
  }
  const gateway=searchConfig(rt.config.modelBrainId);
  if(!gateway)return deny(503,"SEARCH_DISABLED");
  const ctx={user,pool,secret,gateway,session:session.id,limits:rt.config.budget};
  const input=parsed.data;
  try{
    if(input.action==="chat-search"){
      if(!rt.config.ownerGoogleSub||!await lookupOwner(pool,user,rt.config.ownerGoogleSub))
        return deny(403,"OWNER_REQUIRED");
      // Reject other content, even if a client calls the route outside the composer.
      const target=publicSearchIntent(input.query);
      const checked=assertPublicSearchQuery(target,500);
      if(!checked.ok)return deny(400,checked.reasonCode);
      return ok({id:await executeFromChat(ctx,checked.query,input.id)},rid,headers);
    }
    if(input.action==="quote")return ok(quote(ctx,input.query),rid,headers);
    if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
    const id=await execute(ctx,input.query,input);
    return ok({id},rid,headers);
  }catch(error){
    const code=error instanceof Error?error.message:"";
    if(["SEARCH_RECEIPT_CONFLICT","CONSENT_INVALID","PLAN_BLOCKED","INSUFFICIENT_BUDGET","SEARCH_NOT_AUTHORIZED"].includes(code))
      return deny(409,code);
    return deny(503,"CHECK_HISTORY");
  }
});
export const config:Config={path:"/api/v1/public-search"};
