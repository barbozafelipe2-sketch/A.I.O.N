import {readRunnerOperatorTarget} from "../../src/server/coding/operator-plan.js";
import {runnerDispatchAvailability} from "../../src/server/coding/netlify-runner.js";
import {createNetlifyWorkerTransport} from "../../src/server/coding/netlify-worker-transport.js";
import {missionToolsEnabled} from "../../src/server/missions/mission-tool-runtime.js";
import {paidExecutionEnabled} from "../../src/server/queue/platform-executor.js";
import {sharedCoreDispatchEnabled} from "../../src/server/queue/core-dispatch.js";
import type {Config} from "@netlify/functions";
import {lookupOwner} from "../../src/server/auth/identity.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {activeGitHubGrant,githubLinkConfig} from "../../src/server/integrations/github/linked-account.js";
import {githubReadConfig} from "../../src/server/integrations/hosted-read.js";
import {searchConfig} from "../../src/server/integrations/search/transport.js";
import {oauthServices,settings,storedWorkspaceConsent} from "../../src/server/integrations/workspace/oauth.js";
import {configuredWebPush} from "../../src/server/notifications/web-push.js";
import {accountChatNativeConfigIssue,paidChatConfigurationIssue,platformExecutorConfigIssue,readPlatformExecutorConfig} from "../../src/server/queue/platform-executor-config.js";

const path="/api/v1/integrations/status";
const headers={"cache-control":"private, no-store"};
function set(check:()=>unknown){try{return Boolean(check());}catch{return false;}}

export default safeHandler(path,async req=>{
  const rid=newRequestId();
  if(req.method!=="GET")return fail(405,"METHOD_NOT_ALLOWED","Método não permitido",false,rid);
  const auth=await requireSession(req,rid);
  if("response" in auth)return auth.response;
  const {rt,principal}=auth.authed,{authPool:pool,config}=rt,user=principal.userId;
  if(!pool||!config.ownerGoogleSub)return fail(503,"STATUS_UNAVAILABLE","Estado indisponível",true,rid);
  if(!await lookupOwner(pool,user,config.ownerGoogleSub))
    return fail(403,"OWNER_ONLY","Acesso reservado ao proprietário",false,rid);
  const [creds,control,pending]=await Promise.all([
    pool.query<{service:string;scope_set:unknown}>(
      "SELECT service,scope_set FROM oauth_credentials WHERE user_id=$1 AND provider='google' AND subject=$2 AND revoked_at IS NULL",
      [user,config.ownerGoogleSub]),
    pool.query<{dispatch_enabled:boolean}>("SELECT dispatch_enabled FROM system_controls WHERE user_id=$1",[user]),
    pool.query<{tool_id:string;total:number}>(`SELECT tool_id,count(*)::int AS total FROM operations
      WHERE user_id=$1 AND status IN ('DISPATCHING','UNCERTAIN')
        AND tool_id IN ('mission.workspace_write','mission.runner','mission.image','capability.image','capability.drive')
      GROUP BY tool_id`,[user]),
  ]);
  const env=process.env;
  const count=(...ids:string[])=>pending.rows.filter(row=>ids.includes(row.tool_id)).reduce((n,row)=>n+row.total,0);
  const gateway=set(()=>readPlatformExecutorConfig(config.modelBrainId,env));
  const gitLink=githubLinkConfig(config.appOrigin,config.oauthEncryptionKeys,env);
  const gitLinked=gitLink?Boolean(await activeGitHubGrant(pool,user,gitLink)):false;
  const canQueue=paidExecutionEnabled()&&sharedCoreDispatchEnabled(config.appEnv,env)&&
    env.AION_HOSTED_CHAT_RECOVERY_ENABLED==="1"&&env.AION_ROUTINE_SWEEP_ENABLED==="1"&&missionToolsEnabled();
  const transport=canQueue&&env.AION_RUNNER_HOMOLOGATED==="1"?createNetlifyWorkerTransport()??undefined:undefined;
  const dispatch=runnerDispatchAvailability(rt,env,transport);
  const chatIssue=accountChatNativeConfigIssue(env)??platformExecutorConfigIssue(config.modelBrainId,env);
  const localProviders=[
    {id:"gateway",configured:gateway,blocked:chatIssue},
    {id:"paidChat",configured:!chatIssue&&paidExecutionEnabled(env),blocked:chatIssue??paidChatConfigurationIssue(env)},
    {id:"chatReads",configured:paidExecutionEnabled(env)&&!chatIssue&&env.AION_CHAT_EXTERNAL_READS_ENABLED==="1"&&env.AION_INTEGRATION_READS_ENABLED==="1"},
    {id:"chatSearch",configured:paidExecutionEnabled(env)&&!chatIssue&&env.AION_NATIVE_PUBLIC_SEARCH_ENABLED==="1"&&set(()=>searchConfig(config.modelBrainId,env))},
    {id:"missionQueue",configured:canQueue},
    {id:"githubApp",configured:env.AION_INTEGRATION_READS_ENABLED==="1"&&set(()=>githubReadConfig(env))},
    {id:"search",configured:set(()=>searchConfig(config.modelBrainId,env))},
    {id:"github",configured:gitLinked||(env.AION_INTEGRATION_READS_ENABLED==="1"&&set(()=>githubReadConfig(env)))},
    {id:"image",configured:env.AION_IMAGE_HOMOLOGATED==="1"&&Boolean(config.modelImageId&&env.NETLIFY_AI_GATEWAY_KEY&&
      env.OPENAI_BASE_URL&&env.OPENAI_BASE_URL===env.AION_HOMOLOGATED_GATEWAY_URL),pending:count("mission.image","capability.image")},
    {id:"runner",configured:!!dispatch.runner,assisted:!!readRunnerOperatorTarget(),blocked:dispatch.reason,pending:count("mission.runner")},
    {id:"push",configured:set(()=>configuredWebPush(env))},
  ];
  const google=oauthServices.options.map(service=>{
    const grant=creds.rows.find(row=>row.service===service);
    return {service,configured:set(()=>settings(service,config.appOrigin,config.oauthEncryptionKeys)),
      consent:storedWorkspaceConsent(service,grant?.scope_set??null)};
  });
  return ok({snapshotAt:new Date().toISOString(),dispatchEnabled:control.rows[0]?.dispatch_enabled??null,
    google,providers:localProviders,workspacePending:count("mission.workspace_write","capability.drive")},rid,headers);
});
export const config:Config={path};
