import {imageGatewayConfig} from "../../src/server/media/gateway-image.js";
import {productionFeature} from "../../src/server/config/production-feature.js";
import {readRunnerOperatorTarget} from "../../src/server/coding/operator-plan.js";
import {runnerDispatchAvailability,runnerScopeConfigured} from "../../src/server/coding/netlify-runner.js";
import {createNetlifyWorkerTransport} from "../../src/server/coding/netlify-worker-transport.js";
import {isRunnerEnabled} from "../../src/server/settings/settings-service.js";
import {narrationConfigIssue} from "../../src/server/voice/narration.js";
import {missionToolsEnabled} from "../../src/server/missions/mission-tool-runtime.js";
import {paidExecutionEnabled} from "../../src/server/queue/platform-executor.js";
import {sharedCoreDispatchEnabled} from "../../src/server/queue/core-dispatch.js";
import {missionSweepEnabled} from "../../src/server/queue/shared-queue-config.js";
import {hostedRecoveryEnabled} from "../../src/server/queue/native-chat-transport.js";
import type {Config} from "@netlify/functions";
import {lookupOwner} from "../../src/server/auth/identity.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {activeGitHubGrant,githubLinkConfig} from "../../src/server/integrations/github/linked-account.js";
import {githubReadConfig} from "../../src/server/integrations/hosted-read.js";
import {searchConfig} from "../../src/server/integrations/search/transport.js";
import {oauthServices,settings,storedWorkspaceConsent} from "../../src/server/integrations/workspace/oauth.js";
import {configuredWebPush} from "../../src/server/notifications/web-push.js";
import {accountChatNativeConfigIssue,paidChatConfigurationIssue} from "../../src/server/queue/platform-executor-config.js";

import {effectiveChatConfigIssue,resolveEffectiveChatConfig} from "../../src/server/queue/manual-chat-model-config.js";
import {externalChatReadsEnabled,nativeChatSearchConfig} from "../../src/server/queue/approved-external-read.js";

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
  const gateway=set(()=>resolveEffectiveChatConfig(config.modelBrainId,env));
  const gitLink=githubLinkConfig(config.appOrigin,config.oauthEncryptionKeys,env);
  const gitLinked=gitLink?Boolean(await activeGitHubGrant(pool,user,gitLink)):false;
  const canQueue=paidExecutionEnabled()&&sharedCoreDispatchEnabled(config.appEnv,env)&&
    hostedRecoveryEnabled(env)&&missionSweepEnabled(config.appEnv,env)&&missionToolsEnabled();
  const transport=canQueue?createNetlifyWorkerTransport(env)??undefined:undefined;
  const dispatch=runnerDispatchAvailability(rt,env,transport);
  const runnerAllowed=await isRunnerEnabled(pool,user);
  const runnerBlock=!canQueue?"MISSION_QUEUE_DISABLED":!runnerAllowed?"RUNNER_OFF":
    !runnerScopeConfigured(env)?"RUNNER_SCOPE_OR_ISOLATION_INCOMPLETE":
    !transport?.readRunCost||!transport.readRunResult?"RUNNER_TRANSPORT_OR_RECONCILIATION_INCOMPLETE":dispatch.reason;
  const voiceBlock=config.appEnv!=="production"?"NARRATION_UNAVAILABLE":narrationConfigIssue(env);
  const chatIssue=accountChatNativeConfigIssue(env)??effectiveChatConfigIssue(config.modelBrainId,env);
  const localProviders=[
    {id:"gateway",configured:gateway,blocked:chatIssue},
    {id:"paidChat",configured:!chatIssue&&paidExecutionEnabled(env),blocked:chatIssue??paidChatConfigurationIssue(env)},
    {id:"chatReads",configured:paidExecutionEnabled(env)&&!chatIssue&&externalChatReadsEnabled(env)},
    {id:"chatSearch",configured:paidExecutionEnabled(env)&&!chatIssue&&set(()=>nativeChatSearchConfig(config.modelBrainId,env))},
    {id:"missionQueue",configured:canQueue},
    {id:"githubApp",configured:!!gitLink,blocked:!gitLink?"GITHUB_LINK_CONFIG_MISSING":!gitLinked?"GITHUB_LINK_GRANT_MISSING":null},
    {id:"githubCommit",configured:!!gitLink&&gitLinked,blocked:!gitLink?"GITHUB_LINK_CONFIG_MISSING":!gitLinked?"GITHUB_LINK_GRANT_MISSING":null},
    {id:"search",configured:set(()=>searchConfig(config.modelBrainId,env))},
    {id:"github",configured:gitLinked||(productionFeature(env,"AION_INTEGRATION_READS_ENABLED")&&set(()=>githubReadConfig(env)))},
    {id:"image",configured:Boolean(imageGatewayConfig(config.modelImageId,env))&&Number.isSafeInteger(Number(env.AION_FIXED_IMAGE_MICROUSD))&&Number(env.AION_FIXED_IMAGE_MICROUSD)>0,
      blocked:!imageGatewayConfig(config.modelImageId,env)?"IMAGE_GATEWAY_CONFIG":!Number.isSafeInteger(Number(env.AION_FIXED_IMAGE_MICROUSD))||Number(env.AION_FIXED_IMAGE_MICROUSD)<=0?"IMAGE_QUOTE_CONFIG":null,
      pending:count("mission.image","capability.image")},
    {id:"runner",configured:!!dispatch.runner&&!runnerBlock,assisted:!!readRunnerOperatorTarget(),blocked:runnerBlock,pending:count("mission.runner")},
    {id:"narration",configured:voiceBlock===null,blocked:voiceBlock},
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
