import {runnerScopeConfigured} from "../coding/netlify-runner.js";
import {createNetlifyWorkerTransport} from "../coding/netlify-worker-transport.js";
import {externalChatReadsEnabled,nativeChatSearchConfig} from "../queue/approved-external-read.js";
import {platformExecutorConfigIssue} from "../queue/platform-executor-config.js";
import {manualChatReadyModes} from "../queue/manual-chat-model-config.js";
export type CapabilityState="NOT_CONFIGURED"|"CONFIGURED"|"AUTHORIZED"|"CONNECTED"|"OPERATIONAL"|"DEGRADED"|"BLOCKED";
export type CapabilityId="chat.runtime"|"web.search"|"google.read"|"code.runner";
export type CapabilityAvailability={id:CapabilityId;state:CapabilityState;reason:string;dependencies:readonly string[]};
export function capabilityAvailability(modelId:string|undefined,env:Record<string,string|undefined>=process.env):CapabilityAvailability[]{
  const chatIssue=platformExecutorConfigIssue(modelId,env),chatReady=!chatIssue;
  const searchReady=chatReady&&!!nativeChatSearchConfig(modelId,env),googleReady=chatReady&&externalChatReadsEnabled(env);
  const chatRequested=env.AION_EXECUTOR_ENABLED==="1"||manualChatReadyModes(env).length>0;
  const searchRequested=env.AION_NATIVE_PUBLIC_SEARCH_ENABLED==="1"||env.AION_SEARCH_HOMOLOGATED==="1";
  const googleRequested=env.AION_CHAT_EXTERNAL_READS_ENABLED==="1"||env.AION_INTEGRATION_READS_ENABLED==="1";
  const runnerRequested=Boolean(env.AION_RUNNER_REPOSITORY||env.AION_RUNNER_WORKER_URL||env.AION_RUNNER_WORKER_SECRET);
  const runnerConfigured=runnerScopeConfigured(env),transport=createNetlifyWorkerTransport(env);
  const runnerReady=runnerConfigured&&!!transport?.readRunCost&&!!transport?.readRunResult;

  return [
    {id:"chat.runtime",state:chatReady?"CONFIGURED":chatRequested?"BLOCKED":"NOT_CONFIGURED",reason:chatReady?"CONFIGURATION_PRESENT_REMOTE_NOT_PROBED":chatIssue??"EXECUTOR_DISABLED",dependencies:["Gateway","queue transport","pricing","journal"]},
    {id:"web.search",state:searchReady?"CONFIGURED":searchRequested?"BLOCKED":"NOT_CONFIGURED",reason:searchReady?"CONFIGURATION_PRESENT_REMOTE_NOT_PROBED":searchRequested?"SEARCH_GATEWAY_CONFIGURATION_INCOMPLETE":"SEARCH_DISABLED",dependencies:["chat runtime","Gateway search","search tariff","owner session"]},
    {id:"google.read",state:googleReady?"CONFIGURED":googleRequested?"BLOCKED":"NOT_CONFIGURED",reason:googleReady?"OAUTH_NOT_PROBED":googleRequested?"INTEGRATION_READ_CONFIGURATION_INCOMPLETE":"INTEGRATION_READS_DISABLED",dependencies:["chat runtime","service OAuth"]},
    {id:"code.runner",state:runnerReady?"CONFIGURED":runnerRequested?"BLOCKED":"NOT_CONFIGURED",reason:runnerReady?"CONFIGURATION_PRESENT_REMOTE_NOT_PROBED":runnerRequested?(runnerConfigured?"RUNNER_TRANSPORT_OR_RECONCILIATION_INCOMPLETE":"RUNNER_SCOPE_OR_ISOLATION_INCOMPLETE"):"RUNNER_NOT_CONFIGURED",dependencies:["isolated transport","repository allowlist","temporary credentials","durable capability gate"]},
  ];
}
