import {productionFeature} from "../config/production-feature.js";
import {chatDecisionLimit} from "./chat-turn-limits.js";
import {readManualChatModelConfig,resolveEffectiveChatConfig} from "./manual-chat-model-config.js";
import {hostedChatWakeRouting} from "./chat-wake-routing.js";
import {chatExecutionWindow} from "./chat-execution-window.js";
import {awlTransportOperational,ownerPilotTransportOperational,paidChatConfigurationIssue,platformTransportConfigIssue} from "./platform-executor-config.js";
export {platformOpenAiGatewayUrl,readPlatformExecutorConfig} from "./platform-executor-config.js";
export {effectiveChatConfigIssue as platformExecutorConfigIssue} from "./manual-chat-model-config.js";
import {cognitiveMissionEnabled} from "../missions/cognitive-mission.js";
import {externalChatReadsEnabled,makeExternalChatRuntime,nativeChatSearchConfig,publicPageEnabled} from "./approved-external-read.js";
import {projectChatEnabled} from "../chat/project-execution.js";
import type {Runtime} from "../http/runtime.js";
import {lookupOwner} from "../auth/identity.js";
import {netlifyIndependentJournal} from "../journal/blob-journal.js";
import {NetlifyGatewayBrain} from "../models/netlify-gateway.js";
import {ChatExecutor} from "./chat-executor.js";
import {ChatOutbox} from "./outbox.js";
import {AsyncWorkloadsClient} from "@netlify/async-workloads";
import {makeSdkWakeSender} from "./netlify-transport.js";
import {makeNativeChatSender,nativeChatRequested,nativeChatTransportReady} from "./native-chat-transport.js";
import {chatFileSourcesEnabled,uploadService} from "../storage/upload-http.js";
export function platformExecutorEnabled(env:Record<string,string|undefined>=process.env){
  return platformTransportConfigIssue(env)===null;
}

export function paidExecutionEnabled(env:Record<string,string|undefined>=process.env){
  return paidChatConfigurationIssue(env)===null;
}

/** Explicit owner-only trial. Does not mark any provider homologated or
 * enable mission execution. Production dependencies still need review. */
export function ownerChatPilotEnabled(env:Record<string,string|undefined>=process.env){
  return env.APP_ENV==="production"&&!nativeChatRequested(env)&&env.AION_OWNER_CHAT_PILOT_ENABLED==="1"&&ownerPilotTransportOperational(env);
}
export function hostedChatEnabled(env:Record<string,string|undefined>=process.env){
  return paidExecutionEnabled(env)||ownerChatPilotEnabled(env);
}

/** Trusted server-side composition; flags remain disabled until actual homologation. */
export async function composePlatformExecutor(rt:Runtime,ownerId:string,env:Record<string,string|undefined>=process.env,host:"native"|"awl"="awl"){
  if((!platformExecutorEnabled(env)&&!ownerChatPilotEnabled(env))||!rt.authPool||rt.config.appEnv!=="production")return null;
  const pilot=!paidExecutionEnabled(env);
  const settings=resolveEffectiveChatConfig(rt.config.modelBrainId,env,!pilot);
  if(!settings||!await lookupOwner(rt.authPool,ownerId,rt.config.ownerGoogleSub??""))return null;
  const {key,baseUrl,transport,modelId,price,outputBudget,slotVersion}=settings;
  if(pilot&&!ownerChatPilotEnabled(env))return null;
  const gatewayMode=pilot?"OWNER_PILOT":"HOMOLOGATED";
  const allowsMode=()=>pilot?ownerChatPilotEnabled(env)&&!paidExecutionEnabled(env):paidExecutionEnabled(env);
  const full=pilot?{}:env;
  const publicGitHub=env.AION_CHAT_PUBLIC_GITHUB_ENABLED!=="0";
  const nativeSearch=!pilot&&nativeChatSearchConfig(modelId,env)?{modelId,limits:rt.config.budget}:undefined;
  const externalEnv=env; // The runtime isolates repo reads from all other integrations in owner pilot.
  const fullTextSources=productionFeature(full,"AION_STORED_TEXT_ENABLED");
  const uploads=(()=>{try{return fullTextSources||chatFileSourcesEnabled(env)?uploadService(rt,env):null;}catch{return null;}})();
  // Range readers serve bounded attachment references in either authorized
  // scope; full primary-text readers remain a separately enabled capability.
  const sourceReaders=uploads?{
    openRange:(userId:string,id:string,offset:number,length:number,hash:string)=>
      uploads.readTextRange(userId,id,offset,length,hash),
    openProjectRange:(userId:string,projectId:string,id:string,offset:number,length:number,hash:string)=>
      uploads.readTextRange(userId,id,offset,length,hash,projectId),
    ...(fullTextSources?{
      openText:(userId:string,id:string)=>uploads.openText(userId,id),
      openProjectText:(userId:string,projectId:string,id:string)=>uploads.openProjectText(userId,projectId,id),
    }:{}),
  }:{};
  const externalReads=(publicGitHub||publicPageEnabled(env)||externalChatReadsEnabled(full)||nativeSearch)&&rt.config.sessionSecret&&rt.config.ownerGoogleSub
    ?makeExternalChatRuntime(rt.authPool,{
      ownerSub:rt.config.ownerGoogleSub,origin:rt.config.appOrigin,secret:rt.config.sessionSecret,
      keys:rt.config.oauthEncryptionKeys,env:externalEnv,nativeSourcesOnly:pilot,search:nativeSearch,
    }):undefined;
  // ChatExecutor.homologated is its legacy admission bit; the gateway and
  // live permit below retain the exact captured execution mode.
  const executor=new ChatExecutor(rt.authPool,netlifyIndependentJournal(),{
    environment:"production",ownerId,slotVersion,legacyModelAvailable:settings.legacy,
    cognitiveMissions:cognitiveMissionEnabled(full),
    publicWebSearch:()=>!!nativeSearch&&!!nativeChatSearchConfig(modelId,env),
    selectedRuntime:pin=>{
      if(pilot)return null;
      const selected=readManualChatModelConfig(pin,env);
      if(!selected)return null;
      return {slotVersion:selected.slotVersion,outputBudget:selected.outputBudget,price:selected.price,
        contextBytes:selected.price.maxInputTokens-4096,
        makeBrain:permit=>new NetlifyGatewayBrain({...selected,homologated:true,mode:gatewayMode},permit)};
    },
    outputBudget,
    timeoutMs:chatExecutionWindow(host==="native"&&transport.kind==="native"?"native":"awl",env.AION_NATIVE_CHAT_TIMEOUT_MS).timeoutMs,
    price,...(externalReads?{externalReads}:{}),limits:rt.config.budget,homologated:true,
    allowDispatch:allowsMode,contextBytes:price.maxInputTokens-4096,
    decisionLimit:chatDecisionLimit(full.AION_CHAT_DECISION_LIMIT),
    autoContinue:productionFeature(full,"AION_CONTINUATION_ENABLED"),
    autoChunk:productionFeature(full,"AION_CHUNKED_CONTEXT_ENABLED"),
    investigationTools:true,
    internalReadTools:productionFeature(full,"AION_INTERNAL_CHAT_TOOLS_ENABLED"),
    nativeSkills:productionFeature(full,"AION_NATIVE_SKILLS_ENABLED"),
    projectChat:projectChatEnabled(full),
    personalRecall:productionFeature(full,"AION_PERSONAL_MEMORY_ENABLED")&&productionFeature(full,"AION_PERSONAL_CHAT_RECALL_ENABLED"),
    summaryRecall:productionFeature(full,"AION_SUMMARY_CHAT_RECALL_ENABLED"),
    linkedPersonalRecall:productionFeature(full,"AION_PERSONAL_MEMORY_ENABLED")&&productionFeature(full,"AION_PROJECT_CONTEXT_ENABLED")&&productionFeature(full,"AION_PROJECT_LINKED_RECALL_ENABLED"),
    ...sourceReaders,
  },
    permit=>{
      if(!settings.legacy)throw Error("CHAT_MODEL_UNAVAILABLE");
      return new NetlifyGatewayBrain({baseUrl,key,modelId,slotVersion,price,homologated:!pilot,mode:gatewayMode},permit);
    });
  const native=makeNativeChatSender(rt.config.appOrigin,env);
  const nativeReady=nativeChatTransportReady(env);
  const outbox=new ChatOutbox(rt.authPool,"production",projectChatEnabled(full),cognitiveMissionEnabled(full),true,nativeReady);
  // Preserve the scoped project/mission transport and AWL probes. This
  // compatibility path is not an alternative account-chat sender.
  const legacyKey=transport.kind==="awl"?transport.apiKey:awlTransportOperational(env)?env.AWL_API_KEY?.trim():undefined;
  const legacy=legacyKey?new AsyncWorkloadsClient({baseUrl:rt.config.appOrigin,apiKey:legacyKey}):null;
  return {executor,outbox,...hostedChatWakeRouting(rt.authPool,ownerId,native,legacy?{
    send:makeSdkWakeSender(legacy),
    ...(transport.kind==="awl"?{probe:wake=>legacy.send("aion.chat.recover.v1",{data:wake,delayUntil:"4 minutes"})}:{})
  }:null)};
}
