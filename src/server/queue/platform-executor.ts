import {cognitiveMissionEnabled} from "../missions/cognitive-mission.js";
import {externalChatReadsEnabled,makeExternalChatRuntime} from "./approved-external-read.js";
import {projectChatEnabled} from "../chat/project-execution.js";
import type {Runtime} from "../http/runtime.js";
import {lookupOwner} from "../auth/identity.js";
import {netlifyIndependentJournal} from "../journal/blob-journal.js";
import {NetlifyGatewayBrain} from "../models/netlify-gateway.js";
import {ChatExecutor} from "./chat-executor.js";
import {ChatOutbox} from "./outbox.js";
import {AsyncWorkloadsClient} from "@netlify/async-workloads";
import {makeSdkWakeSender} from "./netlify-transport.js";
import {uploadService} from "../storage/upload-http.js";
export function platformExecutorEnabled(env:Record<string,string|undefined>=process.env){
  return env.APP_ENV==="production"&&env.AION_EXECUTOR_ENABLED==="1"&&env.AION_GATEWAY_HOMOLOGATED==="1"&&
    env.AION_JOURNAL_HOMOLOGATED==="1"&&env.AION_AWL_HOMOLOGATED==="1"&&env.AION_AWL_DEPENDENCIES_REVIEWED==="1";
}

export function paidExecutionEnabled(env:Record<string,string|undefined>=process.env){
  return platformExecutorEnabled(env)&&env.AION_PAID_DISPATCH_HOMOLOGATED==="1"&&env.AION_CHAT_ADMISSION_ENABLED==="1";
}

/** Keep deployment pins when present. Without one, bind the OpenAI URL to
 * the origin independently injected by Netlify; never attach the key to
 * an unrelated OPENAI_BASE_URL from team or project settings. */
export function platformOpenAiGatewayUrl(env:Record<string,string|undefined>){
  const candidate=env.OPENAI_BASE_URL;
  const trusted=env.AION_HOMOLOGATED_GATEWAY_URL??env.NETLIFY_AI_GATEWAY_URL;
  if(!candidate||!trusted)return null;
  try{
    const url=new URL(candidate), authority=new URL(trusted);
    if([url,authority].some(value=>value.protocol!=="https:"||value.username||value.password||value.search||value.hash))return null;
    if(env.AION_HOMOLOGATED_GATEWAY_URL ? candidate!==trusted : url.origin!==authority.origin)return null;
    return candidate;
  }catch{return null;}
}

/** The chat entrypoint and worker share one configuration check. It performs
 * no network call and is not proof that a provider has accepted a request. */
export function readPlatformExecutorConfig(modelId:string|undefined,env:Record<string,string|undefined>=process.env){
  const key=env.NETLIFY_AI_GATEWAY_KEY,baseUrl=platformOpenAiGatewayUrl(env),apiKey=env.AWL_API_KEY;
  if(!key||!baseUrl||!apiKey||modelId!=="gpt-6.1-terra"||!env.AION_PRICE_VERSION)return null;
  const parse=(name:string)=>{
    const raw=env[name];
    return raw&&/^\d+$/.test(raw)&&Number.isSafeInteger(Number(raw))&&Number(raw)>0?Number(raw):0;
  };
  const price={version:env.AION_PRICE_VERSION,inputPerMillionMicros:parse("AION_INPUT_PRICE_MICROS"),outputPerMillionMicros:parse("AION_OUTPUT_PRICE_MICROS"),
    maxInputTokens:parse("AION_MAX_INPUT_TOKENS"),maxOutputTokens:parse("AION_MAX_OUTPUT_TOKENS")};
  const outputBudget=parse("AION_OUTPUT_BUDGET"),slotVersion="terra:"+price.version;
  if(!price.inputPerMillionMicros||!price.outputPerMillionMicros||price.maxInputTokens<8192||!outputBudget||outputBudget>price.maxOutputTokens)return null;
  return {key,baseUrl,apiKey,price,outputBudget,slotVersion};
}

/** Trusted server-side composition; flags remain disabled until actual homologation. */
export async function composePlatformExecutor(rt:Runtime,ownerId:string,env:Record<string,string|undefined>=process.env){
  if(!platformExecutorEnabled(env)||!rt.authPool||rt.config.appEnv!=="production")return null;
  const settings=readPlatformExecutorConfig(rt.config.modelBrainId,env);
  if(!settings||!await lookupOwner(rt.authPool,ownerId,rt.config.ownerGoogleSub??""))return null;
  const {key,baseUrl,apiKey,price,outputBudget,slotVersion}=settings;
  const uploads=env.AION_STORED_TEXT_ENABLED==="1"?uploadService(rt,env):null;
  const executor=new ChatExecutor(rt.authPool,netlifyIndependentJournal(),{environment:"production",ownerId,slotVersion,cognitiveMissions:cognitiveMissionEnabled(env),
    outputBudget,timeoutMs:120000,price,...(externalChatReadsEnabled(env)&&rt.config.sessionSecret&&rt.config.ownerGoogleSub?{externalReads:makeExternalChatRuntime(rt.authPool,{ownerSub:rt.config.ownerGoogleSub,origin:rt.config.appOrigin,secret:rt.config.sessionSecret,keys:rt.config.oauthEncryptionKeys,env})}:{}),limits:rt.config.budget,homologated:true,allowDispatch:()=>paidExecutionEnabled(env),contextBytes:price.maxInputTokens-4096,autoContinue:env.AION_CONTINUATION_ENABLED==="1",autoChunk:env.AION_CHUNKED_CONTEXT_ENABLED==="1",internalReadTools:env.AION_INTERNAL_CHAT_TOOLS_ENABLED==="1",nativeSkills:env.AION_NATIVE_SKILLS_ENABLED==="1",projectChat:projectChatEnabled(env),personalRecall:env.AION_PERSONAL_MEMORY_ENABLED==="1"&&env.AION_PERSONAL_CHAT_RECALL_ENABLED==="1",summaryRecall:env.AION_SUMMARY_CHAT_RECALL_ENABLED==="1",linkedPersonalRecall:env.AION_PERSONAL_MEMORY_ENABLED==="1"&&env.AION_PROJECT_CONTEXT_ENABLED==="1"&&env.AION_PROJECT_LINKED_RECALL_ENABLED==="1",...(uploads?{openText:(userId:string,id:string)=>uploads.openText(userId,id),openProjectText:(userId:string,projectId:string,id:string)=>uploads.openProjectText(userId,projectId,id),openProjectRange:(userId:string,projectId:string,id:string,offset:number,length:number,hash:string)=>uploads.readTextRange(userId,id,offset,length,hash,projectId),openRange:(userId:string,id:string,offset:number,length:number,hash:string)=>uploads.readTextRange(userId,id,offset,length,hash)}:{})},
    permit=>new NetlifyGatewayBrain({baseUrl,key,modelId:"gpt-6.1-terra",slotVersion,price,homologated:true},permit));
  const client=new AsyncWorkloadsClient({baseUrl:rt.config.appOrigin,apiKey});
  return {executor,outbox:new ChatOutbox(rt.authPool,"production",projectChatEnabled(env),cognitiveMissionEnabled(env)),send:makeSdkWakeSender(client)};
}
