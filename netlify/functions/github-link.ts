import type {Config} from "@netlify/functions";
import {z} from "zod";
import {lookupOwner} from "../../src/server/auth/identity.js";
import {hasRecentReauth,verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {githubLinkConfig,githubLinkPath,linkedGitHub,linkedRepoRequest,listLinkedRepos,readLinkedRepo} from "../../src/server/integrations/github/linked-account.js";

const headers={"cache-control":"private, no-store","referrer-policy":"no-referrer"};
const commands=z.union([z.object({action:z.literal("connect")}).strict(),
  z.object({action:z.literal("disconnect")}).strict(),
  z.object({action:z.literal("repos"),installationPage:z.number().int().min(1).max(100),
    repoPage:z.number().int().min(1).max(250)}).strict(),linkedRepoRequest]);

async function body(req:Request){
  if(req.headers.get("content-type")?.split(";")[0]!=="application/json")return null;
  const reader=req.body?.getReader();if(!reader)return null;
  const chunks:Uint8Array[]=[];let size=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;
    size+=value.byteLength;if(size>4096)return null;chunks.push(value);}
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))) as unknown;
  }catch{return null;}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
const known=new Set(["GITHUB_RECONNECT","GITHUB_NOT_AUTHORIZED","GITHUB_RESULT_LIMIT","GITHUB_FILE_BLOCKED","GITHUB_NOT_TEXT"]);
export default safeHandler(githubLinkPath,async req=>{
  const id=newRequestId(),auth=await requireSession(req,id);
  if("response" in auth)return auth.response;
  const deny=(status:number,code:string)=>fail(status,code,"Conexão GitHub indisponível.",false,id);
  const {rt,principal,session}=auth.authed,{config,authPool:pool}=rt,user=principal.userId;
  if(!pool||!config.sessionSecret||!config.ownerGoogleSub||
    !await lookupOwner(pool,user,config.ownerGoogleSub))return deny(403,"OWNER_ONLY");
  const c=githubLinkConfig(config.appOrigin,config.oauthEncryptionKeys);
  const url=new URL(req.url);
  const redirect=(result:"connected"|"cancelled"|"error")=>new Response(null,{status:303,
    headers:{...headers,location:config.appOrigin+"/?github="+result}});
  const link=c?linkedGitHub(pool,user,session.id,config.sessionSecret,c):null;
  if(req.method==="GET"){
    if(url.search){
      if(url.searchParams.has("error"))return redirect("cancelled");
      if(!link||url.searchParams.getAll("state").length!==1||url.searchParams.getAll("code").length!==1)
        return redirect("error");
      try{await link.finish(url.searchParams.get("state")!,url.searchParams.get("code")!);return redirect("connected");}
      catch{return redirect("error");}
    }
    return ok({configured:!!link,account:link?await link.status():null,installUrl:c?.installUrl??null},id,headers);
  }
  if(req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  if(url.search||req.headers.get("origin")!==config.appOrigin||
    !verifyCsrfToken(config.sessionSecret,session.id,req.headers.get("x-csrf-token")))return deny(403,"CSRF_INVALID");
  if(!link)return deny(503,"GITHUB_NOT_CONFIGURED");
  const command=commands.safeParse(await body(req));
  if(!command.success)return deny(400,"INVALID_INPUT");
  const input=command.data;
  if((input.action==="connect"||input.action==="disconnect")&&!hasRecentReauth(session,Date.now()))
    return deny(403,"REAUTH_REQUIRED");
  try{
    if(input.action==="connect")return ok({url:await link.begin()},id,headers);
    if(input.action==="disconnect"){await link.disconnect();return ok({disconnected:true},id,headers);}
    const token=await link.access();
    if(input.action==="repos")return ok(await listLinkedRepos(token,input.installationPage,input.repoPage),id,headers);
    return ok(await readLinkedRepo(token,input),id,headers);
  }catch(e){
    const code=e instanceof Error&&known.has(e.message)?e.message:"GITHUB_UNAVAILABLE";
    return deny(code==="GITHUB_NOT_AUTHORIZED"||code==="GITHUB_RECONNECT"||code==="GITHUB_FILE_BLOCKED"?403:
      code==="GITHUB_RESULT_LIMIT"||code==="GITHUB_NOT_TEXT"?422:503,code);
  }
});
export const config:Config={path:githubLinkPath};
