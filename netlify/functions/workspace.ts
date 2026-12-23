import {workspaceWriteFeatureEnabled} from "../../src/server/integrations/workspace/hosted-write.js";
import {productionFeature} from "../../src/server/config/production-feature.js";
import {verifyWorkspaceRead} from "../../src/server/integrations/workspace/verify.js";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {newRequestId,requireSession,safeHandler,ok,fail} from "../../src/server/http/handler.js";
import {lookupOwner} from "../../src/server/auth/identity.js";
import {readProjectJson} from "../../src/server/projects/project-json.js";
import {verifyCsrfToken,hasRecentReauth} from "../../src/server/auth/session.js";
import {grant,services,oauthServices,settings,path,storedWorkspaceConsent,hasSeparateWriteConsent} from "../../src/server/integrations/workspace/oauth.js";
import {exportSources,privateFolder} from "../../src/server/integrations/workspace/export.js";

const command=z.union([
  z.object({service:oauthServices,action:z.literal("verify")}).strict(),
  z.object({service:oauthServices,action:z.literal("connect"),mode:z.enum(["read","write"]).default("read")}).strict(),
  z.object({service:oauthServices,action:z.literal("revoke")}).strict(),
  z.object({service:services,action:z.literal("folder")}).strict(),
  z.object({service:services,action:z.literal("export"),id:z.string().uuid().toLowerCase(),
    folder:z.string().regex(/^[\w-]{10,200}$/),approve:z.literal(true)}).strict()
]);
export default safeHandler(path,async req=>{
  const rid=newRequestId(),auth=await requireSession(req,rid);
  if("response" in auth)return auth.response;
  const {rt,session,principal}=auth.authed,user=principal.userId;
  const pool=rt.authPool,{appOrigin,sessionSecret,ownerGoogleSub,oauthEncryptionKeys}=rt.config;
  const headers={"cache-control":"private, no-store","referrer-policy":"no-referrer"};
  const deny=(status:number,code:string)=>fail(status,code,"Google Workspace indisponível",false,rid);
  if(!pool||!sessionSecret||!ownerGoogleSub)return deny(503,"DISABLED");
  if(!await lookupOwner(pool,user,ownerGoogleSub))return deny(403,"OWNER_ONLY");
  const configs=oauthServices.options.map(s=>settings(s,appOrigin,oauthEncryptionKeys)).filter(c=>c!==null);

  const query=new URL(req.url).searchParams;
  if(req.method==="GET"){
    if(query.has("state")||query.has("code")||query.has("error")){
      const state=query.get("state")??"",c=configs.find(x=>x.service===state.split(".")[0]);
      let status="error";
      try{
        if(c&&hasRecentReauth(session,Date.now())){
          await grant(pool,user,ownerGoogleSub,session.id,sessionSecret,c).finish(state,query.get("code")??"");
          status="connected";
        }
      }catch{status="error";}
      return new Response(null,{status:303,headers:{...headers,location:appOrigin+"/?workspace="+status}});
    }
    const {rows}=configs.length?await pool.query<{service:string;scope_set:unknown}>(
      "SELECT service,scope_set FROM oauth_credentials WHERE user_id=$1 AND provider='google' AND subject=$2 AND revoked_at IS NULL",
      [user,ownerGoogleSub]):{rows:[]};
    return ok(await Promise.all(configs.map(async c=>{
      const row=rows.find(r=>r.service===c.service);
      return {service:c.service,connected:!!row,consent:storedWorkspaceConsent(c.service,row?.scope_set??null),
        disconnectMode:c.sharedClient?"LOCAL":"PROVIDER",
        separateWriteConsent:hasSeparateWriteConsent(c.service),
        missionWriteConfigured:hasSeparateWriteConsent(c.service)&&productionFeature(process.env,"AION_MISSION_TOOLS_ENABLED")&&
          workspaceWriteFeatureEnabled()&&
          productionFeature(process.env,"AION_MISSION_"+c.service.toUpperCase()+"_WRITE_ENABLED"),
        folder:services.safeParse(c.service).success?await privateFolder(pool,user,services.parse(c.service)):null};
    })),rid,headers);
  }
  if(req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  if(req.headers.get("origin")!==appOrigin)return deny(403,"ORIGIN_INVALID");
  if(!verifyCsrfToken(sessionSecret,session.id,req.headers.get("x-csrf-token")))return deny(403,"CSRF_INVALID");
  if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
  const parsed=command.safeParse(await readProjectJson(req,2048).catch(()=>null));
  if(!parsed.success)return deny(400,"INVALID_INPUT");
  const input=parsed.data,c=configs.find(x=>x.service===input.service);
  if(!c)return deny(503,"DISABLED");
  const oauth=grant(pool,user,ownerGoogleSub,session.id,sessionSecret,c);
  try{
    if(input.action==="verify")return ok(await verifyWorkspaceRead(input.service,await oauth.access("read")),rid,headers);
    if(input.action==="connect"){
      if(input.mode==="write"&&!hasSeparateWriteConsent(c.service))return deny(400,"INVALID_INPUT");
      return ok({url:await oauth.begin(input.mode)},rid,headers);
    }
    if(input.action==="revoke"){const result=await oauth.revoke();return ok({revoked:true,...result},rid,headers);}
    const target=services.parse(c.service);
    if(input.action==="folder")return ok({folder:await privateFolder(pool,user,target,await oauth.access())},rid,headers);
    const folder=await privateFolder(pool,user,target);
    if(input.action!=="export"||!folder||input.folder!==folder)return deny(409,"FOLDER_CHANGED");
    return ok(await exportSources(pool,user,input.id,target,await oauth.access(),folder),rid,headers);
  }catch(e){return deny(409,e instanceof Error&&e.message==="RECONNECT"?"RECONNECT":input.action==="verify"?"READ_UNCONFIRMED":"CHECK_EXPORT");}
});
export const config:Config={path:"/api/v1/workspace"};
