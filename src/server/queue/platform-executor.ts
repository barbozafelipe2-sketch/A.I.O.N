import {isPlainChatSql} from "./plain-chat-lane.js";
import {chatExecutionWindow} from "./chat-execution-window.js";
import {awlTransportOperational,chatTransportOperational,ownerPilotTransportOperational,readPlatformExecutorConfig} from "./platform-executor-config.js";
export {platformOpenAiGatewayUrl,platformExecutorConfigIssue,readPlatformExecutorConfig} from "./platform-executor-config.js";
import {cognitiveMissionEnabled} from "../missions/cognitive-mission.js";
import {externalChatReadsEnabled,makeExternalChatRuntime,publicPageEnabled} from "./approved-external-read.js";
import {projectChatEnabled} from "../chat/project-execution.js";
import type {Runtime} from "../http/runtime.js";
import {lookupOwner} from "../auth/identity.js";
import {netlifyIndependentJournal} from "../journal/blob-journal.js";
import {NetlifyGatewayBrain} from "../models/netlify-gateway.js";
import {ChatExecutor} from "./chat-executor.js";
import {ChatOutbox,type Wake} from "./outbox.js";
import {AsyncWorkloadsClient} from "@netlify/async-workloads";
import {makeSdkWakeSender} from "./netlify-transport.js";
import {makeNativeChatSender} from "./native-chat-transport.js";
import {chatFileSourcesEnabled,uploadService} from "../storage/upload-http.js";
export function platformExecutorEnabled(env:Record<string,string|undefined>=process.env){
  return env.APP_ENV==="production"&&env.AION_EXECUTOR_ENABLED==="1"&&env.AION_GATEWAY_HOMOLOGATED==="1"&&
    env.AION_JOURNAL_HOMOLOGATED==="1"&&chatTransportOperational(env);
}

export function paidExecutionEnabled(env:Record<string,string|undefined>=process.env){
  return platformExecutorEnabled(env)&&env.AION_PAID_DISPATCH_HOMOLOGATED==="1"&&env.AION_CHAT_ADMISSION_ENABLED==="1";
}

/** Explicit owner-only trial. Does not mark any provider homologated or
 * enable mission execution. Production dependencies still need review. */
export function ownerChatPilotEnabled(env:Record<string,string|undefined>=process.env){
  return env.APP_ENV==="production"&&env.AION_OWNER_CHAT_PILOT_ENABLED==="1"&&ownerPilotTransportOperational(env);
}
export function hostedChatEnabled(env:Record<string,string|undefined>=process.env){
  return paidExecutionEnabled(env)||ownerChatPilotEnabled(env);
}

/** Trusted server-side composition; flags remain disabled until actual homologation. */
export async function composePlatformExecutor(rt:Runtime,ownerId:string,env:Record<string,string|undefined>=process.env,host:"native"|"awl"="awl"){
  if((!platformExecutorEnabled(env)&&!ownerChatPilotEnabled(env))||!rt.authPool||rt.config.appEnv!=="production")return null;
  const settings=readPlatformExecutorConfig(rt.config.modelBrainId,env);
  if(!settings||!await lookupOwner(rt.authPool,ownerId,rt.config.ownerGoogleSub??""))return null;
  const {key,baseUrl,transport,modelId,price,outputBudget,slotVersion}=settings;
  const pilot=!paidExecutionEnabled(env);
  if(pilot&&!ownerChatPilotEnabled(env))return null;
  const gatewayMode=pilot?"OWNER_PILOT":"HOMOLOGATED";
  const allowsMode=()=>pilot?ownerChatPilotEnabled(env)&&!paidExecutionEnabled(env):paidExecutionEnabled(env);
  const full=pilot?{}:env;
  const publicGitHub=env.AION_CHAT_PUBLIC_GITHUB_ENABLED!=="0";
  const externalEnv=env; // The runtime isolates repo reads from all other integrations in owner pilot.
  const fullTextSources=full.AION_STORED_TEXT_ENABLED==="1";
  const uploads=(()=>{try{return fullTextSources||chatFileSourcesEnabled(env)?uploadService(rt,env):null;}catch{return null;}})();
  // ChatExecutor.homologated is its legacy admission bit; the gateway and
  // live permit below retain the exact captured execution mode.
  const executor=new ChatExecutor(rt.authPool,netlifyIndependentJournal(),{environment:"production",ownerId,slotVersion,cognitiveMissions:cognitiveMissionEnabled(full),
    outputBudget,timeoutMs:chatExecutionWindow(host==="native"&&transport.kind==="native"?"native":"awl",env.AION_NATIVE_CHAT_TIMEOUT_MS).timeoutMs,price,...((publicGitHub||publicPageEnabled(env)||externalChatReadsEnabled(full))&&rt.config.sessionSecret&&rt.config.ownerGoogleSub?{externalReads:makeExternalChatRuntime(rt.authPool,{ownerSub:rt.config.ownerGoogleSub,origin:rt.config.appOrigin,secret:rt.config.sessionSecret,keys:rt.config.oauthEncryptionKeys,env:externalEnv,nativeSourcesOnly:pilot})}:{}),limits:rt.config.budget,homologated:true,allowDispatch:allowsMode,contextBytes:price.maxInputTokens-4096,autoContinue:full.AION_CONTINUATION_ENABLED==="1",autoChunk:full.AION_CHUNKED_CONTEXT_ENABLED==="1",internalReadTools:full.AION_INTERNAL_CHAT_TOOLS_ENABLED==="1",nativeSkills:full.AION_NATIVE_SKILLS_ENABLED==="1",projectChat:projectChatEnabled(full),personalRecall:full.AION_PERSONAL_MEMORY_ENABLED==="1"&&full.AION_PERSONAL_CHAT_RECALL_ENABLED==="1",summaryRecall:full.AION_SUMMARY_CHAT_RECALL_ENABLED==="1",linkedPersonalRecall:full.AION_PERSONAL_MEMORY_ENABLED==="1"&&full.AION_PROJECT_CONTEXT_ENABLED==="1"&&full.AION_PROJECT_LINKED_RECALL_ENABLED==="1",...(uploads?{openRange:(userId:string,id:string,offset:number,length:number,hash:string)=>uploads.readTextRange(userId,id,offset,length,hash),...(fullTextSources?{openText:(userId:string,id:string)=>uploads.openText(userId,id),openProjectText:(userId:string,projectId:string,id:string)=>uploads.openProjectText(userId,projectId,id),openProjectRange:(userId:string,projectId:string,id:string,offset:number,length:number,hash:string)=>uploads.readTextRange(userId,id,offset,length,hash,projectId)}:{})}:{})},
    permit=>new NetlifyGatewayBrain({baseUrl,key,modelId,slotVersion,price,homologated:!pilot,mode:gatewayMode},permit));
  const outbox=new ChatOutbox(rt.authPool,"production",projectChatEnabled(full),cognitiveMissionEnabled(full),true);
  if(transport.kind==="native"){
    const native=makeNativeChatSender(rt.config.appOrigin,env);
    // A ready native lane makes ordinary chat independent, without moving
    // existing mission or project execution when the legacy target remains valid.
    const legacyKey=env.AWL_API_KEY?.trim(),pool=rt.authPool;
    if(!legacyKey||!awlTransportOperational(env))return {executor,outbox,send:native,probe:undefined};
    const legacy=makeSdkWakeSender(new AsyncWorkloadsClient({baseUrl:rt.config.appOrigin,apiKey:legacyKey}));
    return {executor,outbox,probe:undefined,send:async(wake:Wake)=>{
      const {rows:[row]}=await pool.query<{plain:boolean}>(`SELECT (${isPlainChatSql()} OR COALESCE(t.acceptance->'externalRead'->'input'->>'action' IN ('github.publicSnapshot','github.repositorySnapshot'),FALSE)) AS plain
        FROM tasks t WHERE t.user_id=$1 AND t.id=$2 AND t.version=$3 AND t.kind='CHAT'`,[ownerId,wake.taskId,wake.expectedVersion]);
      if(!row)return {accepted:false};
      return row.plain?native(wake):legacy(wake);
    }};
  }
  const client=new AsyncWorkloadsClient({baseUrl:rt.config.appOrigin,apiKey:transport.apiKey});
  return {executor,outbox,send:makeSdkWakeSender(client),
    probe:(wake:Wake)=>client.send("aion.chat.recover.v1",{data:wake,delayUntil:"4 minutes"})};
}
