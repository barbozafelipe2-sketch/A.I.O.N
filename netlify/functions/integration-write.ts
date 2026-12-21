import {productionFeature} from "../../src/server/config/production-feature.js";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {verifyCsrfToken,hasRecentReauth} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {grant,services,settings} from "../../src/server/integrations/workspace/oauth.js";
import {integrationErrorCode} from "../../src/server/integrations/hosted-read.js";
import {workspaceWriteInput,extendedMissionWrite,prepareWorkspaceWrite,executeWorkspaceWrite,writeStatus,driveReconcileInput,reconcileDriveCreate} from "../../src/server/integrations/workspace/hosted-write.js";

const path="/api/v1/integrations/write";
const operationId=z.string().uuid().toLowerCase();
const command=z.discriminatedUnion("command",[
  z.object({command:z.literal("prepare"),input:workspaceWriteInput}).strict(),
  z.object({command:z.literal("confirm"),input:workspaceWriteInput,operationId,expires:z.number().int().safe(),signature:z.string().regex(/^[a-f0-9]{64}$/),approve:z.literal(true)}).strict(),
  z.object({command:z.literal("status"),operationId}).strict(),
  z.object({command:z.literal("reconcileDrive"),operationId,input:driveReconcileInput}).strict(),
]);
async function bounded(req:Request){
  if(req.headers.get("content-type")?.split(";")[0]!=="application/json")return null;
  const reader=req.body?.getReader();if(!reader)return null;
  const chunks:Uint8Array[]=[];let total=0;
  try{
    for(;;){const next=await reader.read();if(next.done)break;total+=next.value.byteLength;if(total>100000)return null;chunks.push(next.value);}
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))) as unknown;
  }catch{return null;}finally{await reader.cancel().catch(()=>undefined);reader.releaseLock();}
}
export default safeHandler(path,async req=>{
  const rid=newRequestId(),deny=(status:number,code:string)=>fail(status,code,"Workspace write unavailable",false,rid);
  const url=new URL(req.url);
  if(url.pathname!==path||url.search)return deny(404,"NOT_FOUND");
  if(req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  const auth=await requireSession(req,rid);if("response" in auth)return auth.response;
  const {rt,session,principal}=auth.authed,{sessionSecret,appOrigin,ownerGoogleSub,oauthEncryptionKeys}=rt.config,pool=rt.authPool;
  if(!pool||!sessionSecret||!ownerGoogleSub)return deny(503,"DISABLED");
  if(req.headers.get("origin")!==appOrigin||!verifyCsrfToken(sessionSecret,session.id,req.headers.get("x-csrf-token")))return deny(403,"CSRF_INVALID");
  if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
  const parsed=command.safeParse(await bounded(req));if(!parsed.success)return deny(400,"INVALID_INPUT");
  const data=parsed.data,scope={userId:principal.userId,sessionId:session.id,secret:sessionSecret},headers={"cache-control":"private, no-store"};
  if(data.command==="status"){
    const result=await writeStatus(pool,principal.userId,data.operationId);
    return result?ok(result,rid,headers):deny(404,"NOT_FOUND");
  }
  if(!productionFeature(process.env,"AION_INTEGRATION_WRITES_ENABLED"))return deny(503,"DISABLED");
  if(extendedMissionWrite(data.input))return deny(403,"MISSION_APPROVAL_REQUIRED");
  const service=services.parse(data.input.action.split(".")[0]);
  const cfg=settings(service,appOrigin,oauthEncryptionKeys);if(!cfg)return deny(503,"DISABLED");
  if(data.command==="prepare")return ok(prepareWorkspaceWrite(scope,data.input),rid,headers);
  const oauth=grant(pool,scope.userId,ownerGoogleSub,session.id,sessionSecret,cfg);
  try{
    if(data.command==="reconcileDrive"){
      const result=await reconcileDriveCreate(pool,scope,data.operationId,data.input,()=>oauth.access());
      return result?ok(result,rid,headers):deny(404,"NOT_FOUND");
    }
    return ok(await executeWorkspaceWrite(pool,scope,data,()=>oauth.access()),rid,headers);
  }
  catch(e){
    const code=integrationErrorCode(e);
    return deny(code==="DENIED"||code==="RECONNECT"?403:code==="RATE_LIMIT"?429:503,code);
  }
});
export const config:Config={path:"/api/v1/integrations/write"};
