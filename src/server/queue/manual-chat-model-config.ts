import { createHash } from "node:crypto";
import { CHAT_MODEL_CATALOG, pinChatModel, readPinnedChatModel, type PinnedChatModel } from "../../shared/contracts/chat-model-selection.js";
import { platformOpenAiGatewayUrl } from "./platform-executor-config.js";

type Env=Record<string,string|undefined>;
const integer=(value:string|undefined)=>value&&/^\d+$/.test(value)&&Number.isSafeInteger(Number(value))&&Number(value)>0?Number(value):0;
function geminiGatewayUrl(env:Env){
  try{
    const candidate=env.GOOGLE_GEMINI_BASE_URL;
    const url=new URL(candidate??""),authority=new URL(env.NETLIFY_AI_GATEWAY_URL??"");
    if(url.protocol!=="https:"||url.origin!==authority.origin||url.username||url.password||url.search||url.hash)return null;
    return candidate??null;
  }catch{return null;}
}
export function readManualChatModelConfig(model: PinnedChatModel, env:Env=process.env) {
  const pin=readPinnedChatModel(model);
  if(!pin||env.AION_MANUAL_CHAT_MODELS_ENABLED!=="1")return null;
  const prefix="AION_CHAT_"+pin.mode.toUpperCase()+"_";
  const version=env[prefix+"PRICE_VERSION"];
  if(!version||!/^[a-zA-Z0-9_.-]{1,48}$/.test(version))return null;
  const maxInputTokens=integer(env[prefix+"MAX_INPUT_TOKENS"]),maxOutputTokens=integer(env[prefix+"MAX_OUTPUT_TOKENS"]);
  const inputPerMillionMicros=integer(env[prefix+"INPUT_PRICE_MICROS"]),outputPerMillionMicros=integer(env[prefix+"OUTPUT_PRICE_MICROS"]);
  const outputBudget=integer(env[prefix+"OUTPUT_BUDGET"]);
  if(!inputPerMillionMicros||!outputPerMillionMicros||maxInputTokens<8192||maxInputTokens>200000||!outputBudget||outputBudget>maxOutputTokens)return null;
  const baseUrl=pin.provider==="gemini"?geminiGatewayUrl(env):platformOpenAiGatewayUrl(env);
  const key=pin.provider==="gemini"?env.GEMINI_API_KEY:env.NETLIFY_AI_GATEWAY_KEY;
  if(!baseUrl||!key||/[\r\n]/.test(key))return null;
  const price={version:pin.mode+":"+version,maxInputTokens,maxOutputTokens,inputPerMillionMicros,outputPerMillionMicros};
  const slotVersion=pin.modelId+":"+createHash("sha256").update(JSON.stringify([pin.provider,baseUrl,price,outputBudget])).digest("hex");
  return {modelId:pin.modelId,provider:pin.provider,key,baseUrl,price,outputBudget,slotVersion};
}
export function manualChatReadyModes(env:Env=process.env){
  return (Object.keys(CHAT_MODEL_CATALOG) as Array<keyof typeof CHAT_MODEL_CATALOG>).filter(mode=>{
    const model=pinChatModel(mode);
    return model!==null&&readManualChatModelConfig(model,env)!==null;
  });
}
