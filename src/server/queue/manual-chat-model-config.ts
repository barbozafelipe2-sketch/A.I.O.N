import {productionFeature} from "../config/production-feature.js";
import { createHash } from "node:crypto";
import { CHAT_MODEL_CATALOG, pinChatModel, readPinnedChatModel, type PinnedChatModel } from "../../shared/contracts/chat-model-selection.js";
import { platformExecutorConfigIssue, platformOpenAiGatewayUrl, readPlatformExecutorConfig } from "./platform-executor-config.js";

import { nativeChatTransportReady } from "./native-chat-transport.js";

type Env=Record<string,string|undefined>;
const integer=(value:string|undefined)=>value&&/^\d+$/.test(value)&&Number.isSafeInteger(Number(value))&&Number(value)>0?Number(value):0;
function secureGateway(value:string|undefined){
  try{
    const url=new URL(value??"");
    return url.protocol==="https:"&&!url.username&&!url.password&&!url.search&&!url.hash?url:null;
  }catch{return null;}
}
function geminiGatewayPair(env:Env){
  const candidate=env.GOOGLE_GEMINI_BASE_URL;
  const authority=secureGateway(env.NETLIFY_AI_GATEWAY_URL);
  const provider=secureGateway(candidate);
  if(!authority||(candidate!==undefined&&provider?.origin!==authority.origin))return null;
  if(candidate&&env.GEMINI_API_KEY)return {baseUrl:candidate,key:env.GEMINI_API_KEY};
  // Use Netlify's injected pair together; never send a provider-specific key
  // to a fallback URL or silently switch away from the selected Gemini model.
  return env.NETLIFY_AI_GATEWAY_URL&&env.NETLIFY_AI_GATEWAY_KEY?
    {baseUrl:env.NETLIFY_AI_GATEWAY_URL,key:env.NETLIFY_AI_GATEWAY_KEY}:null;
}
function anthropicGatewayPair(env:Env){
  const authority=secureGateway(env.NETLIFY_AI_GATEWAY_URL);
  const provider=secureGateway(env.ANTHROPIC_BASE_URL);
  if(!authority||!provider||provider.origin!==authority.origin)return null;
  return {baseUrl:provider.toString(),key:env.NETLIFY_AI_GATEWAY_KEY};
}
// Actual support on Netlify's OpenRouter route must be established separately
// from native Gemini availability and injected OpenRouter credentials.
const FLASH_OPENROUTER_ID="google/gemini-3.8-flash";
function flashOpenRouterPair(env:Env){
  if(env.AION_CHAT_FLASH_OPENROUTER_MODEL_ID!==FLASH_OPENROUTER_ID)return null;
  const authority=secureGateway(env.NETLIFY_AI_GATEWAY_URL),provider=secureGateway(env.OPENROUTER_BASE_URL);
  const key=env.OPENROUTER_API_KEY;
  if(!authority||!provider||provider.origin!==authority.origin||!key||!key.trim()||/[\r\n]/.test(key))return null;
  return {baseUrl:provider.toString(),key};
}
export function readManualChatModelConfig(model: PinnedChatModel, env:Env=process.env) {
  const pin=readPinnedChatModel(model);
  if(!pin||!productionFeature(env,"AION_MANUAL_CHAT_MODELS_ENABLED"))return null;
  const nativePair=pin.provider==="gemini"?geminiGatewayPair(env):
    pin.provider==="anthropic"?anthropicGatewayPair(env):
    {baseUrl:platformOpenAiGatewayUrl(env),key:env.NETLIFY_AI_GATEWAY_KEY};
  const nativeKey=nativePair?.key;
  const nativeReady=!!nativePair?.baseUrl&&!!nativeKey&&!!nativeKey.trim()&&!/[\r\n]/.test(nativeKey);
  // Alternative route selection precedes admission/reservation. A dispatched
  // operation never automatically retries, and other model choices are intact.
  const flash=pin.mode==="chat"&&pin.provider==="gemini"&&pin.modelId==="gemini-3.8-flash";
  const useOpenRouter=flash&&(!nativeReady||env.AION_CHAT_FLASH_DIRECT_UNAVAILABLE==="1");
  const pair=useOpenRouter?flashOpenRouterPair(env):nativePair;
  const provider=useOpenRouter?"openrouter" as const:pin.provider;
  const prefix=useOpenRouter?"AION_CHAT_FLASH_OPENROUTER_":"AION_CHAT_"+pin.mode.toUpperCase()+"_";
  const version=env[prefix+"PRICE_VERSION"];
  if(!version||!/^[a-zA-Z0-9_.-]{1,48}$/.test(version))return null;
  const maxInputTokens=integer(env[prefix+"MAX_INPUT_TOKENS"]),maxOutputTokens=integer(env[prefix+"MAX_OUTPUT_TOKENS"]);
  const inputPerMillionMicros=integer(env[prefix+"INPUT_PRICE_MICROS"]),outputPerMillionMicros=integer(env[prefix+"OUTPUT_PRICE_MICROS"]);
  const outputBudget=integer(env[prefix+"OUTPUT_BUDGET"]);
  if(!inputPerMillionMicros||!outputPerMillionMicros||maxInputTokens<8192||maxInputTokens>200000||!outputBudget||outputBudget>maxOutputTokens)return null;
  const baseUrl=pair?.baseUrl,key=pair?.key;
  if(!baseUrl||!key||/[\r\n]/.test(key))return null;
  const price={version:(useOpenRouter?"chat:openrouter:":pin.mode+":")+version,maxInputTokens,maxOutputTokens,inputPerMillionMicros,outputPerMillionMicros};
  const slotVersion=pin.modelId+":"+createHash("sha256").update(JSON.stringify([provider,baseUrl,price,outputBudget])).digest("hex");
  return {modelId:pin.modelId,provider,key,baseUrl,price,outputBudget,slotVersion};
}
/** Selection policy is independent of provider readiness: an empty list is
 * unavailable, not permission to substitute an unselected legacy model. */
export function manualChatSelectionRequired(env:Env=process.env,pilot=false){
  return !pilot&&productionFeature(env,"AION_MANUAL_CHAT_MODELS_ENABLED");
}
export function manualChatReadyModes(env:Env=process.env){
  return (Object.keys(CHAT_MODEL_CATALOG) as Array<keyof typeof CHAT_MODEL_CATALOG>).filter(mode=>{
    const model=pinChatModel(mode);
    return model!==null&&readManualChatModelConfig(model,env)!==null;
  });
}

// A ready selected-model deployment does not need a second unused Terra
// configuration. These defaults are only sizing data for composition; no
// unpinned attempt is allowed to dispatch through a manual price/route.
export function resolveEffectiveChatConfig(modelId:string|undefined,env:Env=process.env,allowManual=true){
  const legacy=readPlatformExecutorConfig(modelId,env);
  if(legacy)return {...legacy,legacy:true} as const;
  if(!allowManual||!nativeChatTransportReady(env))return null;
  for(const mode of manualChatReadyModes(env)){
    const pin=pinChatModel(mode);
    const route=pin?readManualChatModelConfig(pin,env):null;
    if(route)return {...route,legacy:false,transport:{kind:"native"}} as const;
  }
  return null;
}
export function effectiveChatConfigIssue(modelId:string|undefined,env:Env=process.env,allowManual=true){
  return resolveEffectiveChatConfig(modelId,env,allowManual)?null:platformExecutorConfigIssue(modelId,env);
}
