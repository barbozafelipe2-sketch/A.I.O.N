import {productionFeature} from "../config/production-feature.js";
import {nativeChatRequested,nativeChatTransportReady} from "./native-chat-transport.js";

/** Only the explicitly approved model is admitted. Never replace an
 * absent or mismatched configured ID with a default. */
const approvedBrainModelId="gpt-6.1-terra";

/** The retired AWL transport's attestations cannot block the native worker.
 * Native readiness is distinct: key and recovery. This shared check still serves legacy scoped work and already-delivered receipts, not new account-chat admission. */
export function chatTransportOperational(env:Record<string,string|undefined>){
  const selection=env.AION_NATIVE_CHAT_BACKGROUND_ENABLED;
  if(selection!==undefined&&selection!=="0"&&selection!=="1")return false;
  if(nativeChatRequested(env))
    return nativeChatTransportReady(env);
  return awlTransportOperational(env);
}

export function accountChatNativeConfigIssue(env:Record<string,string|undefined>=process.env){
  const configured=env.AION_NATIVE_CHAT_BACKGROUND_ENABLED;
  if(configured!==undefined&&configured!=="0"&&configured!=="1")return "CHAT_TRANSPORT_CONFIG" as const;
  return nativeChatTransportReady(env)?null:"NATIVE_CHAT_RECOVERY" as const;
}

export function awlTransportOperational(env:Record<string,string|undefined>){
  return env.AION_AWL_HOMOLOGATED==="1"&&env.AION_AWL_DEPENDENCIES_REVIEWED==="1";
}

export function ownerPilotTransportOperational(env:Record<string,string|undefined>){
  const selection=env.AION_NATIVE_CHAT_BACKGROUND_ENABLED;
  if(selection!==undefined&&selection!=="0"&&selection!=="1")return false;
  return nativeChatRequested(env)?chatTransportOperational(env):env.AION_AWL_DEPENDENCIES_REVIEWED==="1";
}

/** Netlify issues a paired gateway URL and key. If the provider-specific
 * override is absent or invalid, use that pair rather than trusting the
 * override or sending a credential to a different origin. Manual pins stay exact. */
export function platformOpenAiGatewayUrl(env:Record<string,string|undefined>){
  const secure=(value:string|undefined)=>{
    if(!value)return null;
    try{
      const url=new URL(value);
      return url.protocol==="https:"&&!url.username&&!url.password&&!url.search&&!url.hash?url:null;
    }catch{return null;}
  };
  const candidate=env.OPENAI_BASE_URL,requested=secure(candidate);
  const pinned=env.AION_HOMOLOGATED_GATEWAY_URL;
  const injected=env.NETLIFY_AI_GATEWAY_URL,authority=secure(injected);
  if(pinned!==undefined){
    // A deliberate override must match the exact approved pin. Netlify's
    // injected endpoint is equally valid when no override was duplicated.
    if(candidate!==undefined)return requested&&candidate===pinned?candidate:null;
    return authority&&injected===pinned?injected:null;
  }
  if(!authority)return null;
  return requested?.origin===authority.origin?candidate??null:injected??null;
}

/** The chat entrypoint and worker share one configuration check. It performs
 * no network call and is not proof that a provider has accepted a request. */
function inspectPlatformExecutorConfig(modelId:string|undefined,env:Record<string,string|undefined>=process.env){
  const key=env.NETLIFY_AI_GATEWAY_KEY,baseUrl=platformOpenAiGatewayUrl(env);
  if(!key)return {issue:"GATEWAY_CREDENTIAL" as const};
  if(!baseUrl)return {issue:"GATEWAY_ROUTE" as const};
  const selection=env.AION_NATIVE_CHAT_BACKGROUND_ENABLED;
  if(selection!==undefined&&selection!=="0"&&selection!=="1")return {issue:"CHAT_TRANSPORT_CONFIG" as const};
  const native=nativeChatRequested(env);
  if(native&&!nativeChatTransportReady(env))
    return {issue:"NATIVE_CHAT_RECOVERY" as const};
  const apiKey=env.AWL_API_KEY?.trim();
  const transport=native?{kind:"native" as const}:apiKey?{kind:"awl" as const,apiKey}:null;
  if(!transport)return {issue:"ASYNC_QUEUE" as const};
  if(modelId!==approvedBrainModelId)return {issue:"MODEL_SELECTION" as const};
  if(!env.AION_PRICE_VERSION)return {issue:"PRICE_CONFIGURATION" as const};
  const parse=(name:string)=>{
    const raw=env[name];
    return raw&&/^\d+$/.test(raw)&&Number.isSafeInteger(Number(raw))&&Number(raw)>0?Number(raw):0;
  };
  const price={version:env.AION_PRICE_VERSION,inputPerMillionMicros:parse("AION_INPUT_PRICE_MICROS"),outputPerMillionMicros:parse("AION_OUTPUT_PRICE_MICROS"),
    maxInputTokens:parse("AION_MAX_INPUT_TOKENS"),maxOutputTokens:parse("AION_MAX_OUTPUT_TOKENS")};
  const outputBudget=parse("AION_OUTPUT_BUDGET"),slotVersion="terra:"+price.version;
  if(!price.inputPerMillionMicros||!price.outputPerMillionMicros||price.maxInputTokens<8192||!outputBudget||outputBudget>price.maxOutputTokens)return {issue:"PRICE_CONFIGURATION" as const};
  return {settings:{key,baseUrl,transport,modelId,price,outputBudget,slotVersion}};
}


/** Authenticated chat diagnostics expose only these fixed labels, not configuration values. */
export function platformExecutorConfigIssue(modelId:string|undefined,env:Record<string,string|undefined>=process.env){
  return inspectPlatformExecutorConfig(modelId,env).issue??null;
}
export function readPlatformExecutorConfig(modelId:string|undefined,env:Record<string,string|undefined>=process.env){
  return inspectPlatformExecutorConfig(modelId,env).settings??null;
}


/** Only fixed diagnostic codes leave the server. This checks the full paid
 * lane, not owner-pilot eligibility, available balance, or provider health. */
export function platformTransportConfigIssue(env:Record<string,string|undefined>=process.env){
  if(env.APP_ENV!=="production")return "ENVIRONMENT";
  const native=nativeChatRequested(env);
  if(native?!productionFeature(env,"AION_EXECUTOR_ENABLED"):env.AION_EXECUTOR_ENABLED!=="1")return "EXECUTOR_DISABLED";
  // Legacy AWL keeps its rollout checklist. The native worker instead checks
  // its own signed transport and recovery, then enforces SQL control, budget
  // and the real journal at dispatch. A second attestation cannot unlock it.
  if(!native&&env.AION_GATEWAY_HOMOLOGATED!=="1")return "GATEWAY_NOT_HOMOLOGATED";
  if(!native&&env.AION_JOURNAL_HOMOLOGATED!=="1")return "JOURNAL_NOT_HOMOLOGATED";
  if(!chatTransportOperational(env))return "CHAT_TRANSPORT_NOT_READY";
  return null;
}
export function paidChatConfigurationIssue(env:Record<string,string|undefined>=process.env){
  const issue=platformTransportConfigIssue(env);
  if(issue)return issue;
  if(!nativeChatRequested(env)&&!productionFeature(env,"AION_PAID_DISPATCH_HOMOLOGATED"))return "PAID_DISPATCH_NOT_HOMOLOGATED";
  if(!productionFeature(env,"AION_CHAT_ADMISSION_ENABLED"))return "CHAT_ADMISSION_DISABLED";
  return null;
}
