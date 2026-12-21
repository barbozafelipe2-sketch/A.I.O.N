import {productionFeature} from "../../src/server/config/production-feature.js";
import {activeGitHubGrant,githubLinkConfig,linkedGitHub,permittedGitHubSnapshot,publicGitHubSnapshot} from "../../src/server/integrations/github/linked-account.js";
import type {Config} from "@netlify/functions";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {verifyCsrfToken,hasRecentReauth} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {grant,oauthServices,settings} from "../../src/server/integrations/workspace/oauth.js";
import {integrationReadInput,executeGoogleRead,executeGitHubRead,executeLinkedGitHubRead,githubReadConfig,integrationErrorCode} from "../../src/server/integrations/hosted-read.js";

const path="/api/v1/integrations/read";
async function reserveRead(pool:AuthPool,user:string,action:string,requestId:string){
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const {rows:[owner]}=await db.query("SELECT id FROM users WHERE id=$1 AND status='ACTIVE' FOR UPDATE",[user]);
    if(!owner){await db.query("ROLLBACK");return false;}
    const {rows:[count]}=await db.query<{n:number}>("SELECT count(*)::int AS n FROM audit_events WHERE user_id=$1 AND event_type='INTEGRATION_READ_REQUESTED' AND occurred_at>clock_timestamp()-interval '1 minute'",[user]);
    if(!count||count.n>=20){await db.query("ROLLBACK");return false;}
    await db.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,correlation_id,occurred_at) VALUES($1,'USER','INTEGRATION_READ_REQUESTED','INTEGRATION',$2,$3,clock_timestamp())",[user,action,requestId]);
    await db.query("COMMIT");return true;
  }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
async function readBody(req:Request){
  if(req.headers.get("content-type")?.split(";")[0]!=="application/json")return null;
  const reader=req.body?.getReader();if(!reader)return null;
  const chunks:Uint8Array[]=[];let total=0;
  try{
    for(;;){const p=await reader.read();if(p.done)break;total+=p.value.byteLength;if(total>8192)return null;chunks.push(p.value);}
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))) as unknown;
  }catch{return null;}finally{await reader.cancel().catch(()=>undefined);reader.releaseLock();}
}
export default safeHandler(path,async req=>{
  const rid=newRequestId(),deny=(status:number,code:string)=>fail(status,code,"Integration read unavailable",status>=500||status===429,rid);
  if(req.method!=="POST")return deny(405,"METHOD_NOT_ALLOWED");
  if(!productionFeature(process.env,"AION_INTEGRATION_READS_ENABLED"))return deny(503,"DISABLED");
  const auth=await requireSession(req,rid);if("response" in auth)return auth.response;
  const {rt,principal,session}=auth.authed,{sessionSecret,ownerGoogleSub,appOrigin,oauthEncryptionKeys}=rt.config,pool=rt.authPool;
  if(!pool||!sessionSecret||!ownerGoogleSub)return deny(503,"DISABLED");
  if(req.headers.get("origin")!==appOrigin||!verifyCsrfToken(sessionSecret,session.id,req.headers.get("x-csrf-token")))return deny(403,"CSRF_INVALID");
  if(!hasRecentReauth(session,Date.now()))return deny(403,"REAUTH_REQUIRED");
  const parsed=integrationReadInput.safeParse(await readBody(req));if(!parsed.success)return deny(400,"INVALID_INPUT");
  const input=parsed.data,user=principal.userId;
  if(!await reserveRead(pool,user,input.action,rid))return deny(429,"RATE_LIMIT");
  try{
    let result:unknown;
    if(input.action==="github.publicSnapshot"||input.action==="github.repositorySnapshot"){
      if(process.env.AION_CHAT_PUBLIC_GITHUB_ENABLED==="0")return deny(503,"DISABLED");
      const link=input.action==="github.repositorySnapshot"?githubLinkConfig(appOrigin,oauthEncryptionKeys,process.env):null;
      result=link&&await activeGitHubGrant(pool,user,link)
        ?await permittedGitHubSnapshot(input.repo,()=>linkedGitHub(pool,user,session.id,sessionSecret,link).access(),input.file)
        :await publicGitHubSnapshot(input.repo,input.file);
    }else if(input.action.startsWith("github.")){
      if(!productionFeature(process.env,"AION_GITHUB_READ_ENABLED"))return deny(503,"DISABLED");
      const cfg=githubLinkConfig(appOrigin,oauthEncryptionKeys);
      const binding=cfg?await activeGitHubGrant(pool,user,cfg):null;
      if(cfg&&binding){
        const link=linkedGitHub(pool,user,session.id,sessionSecret,cfg);
        result=await executeLinkedGitHubRead(input,async()=>{
          const token=await link.access();
          if(await activeGitHubGrant(pool,user,cfg)!==binding)throw Error("GITHUB_RECONNECT");
          return token;
        });
        if(await activeGitHubGrant(pool,user,cfg)!==binding)throw Error("GITHUB_RECONNECT");
      }else{
        const config=githubReadConfig();if(!config)return deny(503,"DISABLED");
        result=await executeGitHubRead(input,config);
      }
    }else{
      const service=oauthServices.parse(input.action.split(".")[0]);
      const config=settings(service,appOrigin,oauthEncryptionKeys);if(!config)return deny(503,"DISABLED");
      const oauth=grant(pool,user,ownerGoogleSub,session.id,sessionSecret,config);
      result=await executeGoogleRead(input,()=>oauth.access());
    }
    await pool.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,correlation_id,occurred_at) VALUES($1,'USER','INTEGRATION_READ_COMPLETED','INTEGRATION',$2,$3,clock_timestamp())",[user,input.action,rid]);
    return ok({action:input.action,result,trust:"UNTRUSTED_EXTERNAL_DATA"},rid,{"cache-control":"private, no-store"});
  }catch(error){
    const code=integrationErrorCode(error);
    await pool.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,correlation_id,safe_metadata,occurred_at) VALUES($1,'USER','INTEGRATION_READ_FAILED','INTEGRATION',$2,$3,$4::jsonb,clock_timestamp())",[user,input.action,rid,JSON.stringify({code})]);
    return deny(code==="DENIED"||code==="RECONNECT"?403:code==="NOT_FOUND"?404:code==="RATE_LIMIT"?429:code==="INVALID_INPUT"?400:503,code);
  }
});
export const config:Config={path:"/api/v1/integrations/read"};
