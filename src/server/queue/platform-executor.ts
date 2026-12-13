import type {Runtime} from "../http/runtime.js";
import {lookupOwner} from "../auth/identity.js";
import {netlifyIndependentJournal} from "../journal/blob-journal.js";
import {NetlifyGatewayBrain} from "../models/netlify-gateway.js";
import {ChatExecutor} from "./chat-executor.js";
import {ChatOutbox} from "./outbox.js";
import {makeNetlifyWakeSender} from "./netlify-transport.js";

/** Intended only for a trusted server-side Async Workloads subscriber.
 * No public function or schedule is registered until the SDK/extension and
 * live provider gates are homologated. Env flags default to disabled. */
export async function composePlatformExecutor(rt:Runtime,ownerId:string,env:Record<string,string|undefined>=process.env){
  if(env.AION_EXECUTOR_ENABLED!=="1"||env.AION_GATEWAY_HOMOLOGATED!=="1"||env.AION_JOURNAL_HOMOLOGATED!=="1"||
    env.AION_AWL_HOMOLOGATED!=="1"||!rt.authPool||rt.config.appEnv!=="production")return null;
  if(!await lookupOwner(rt.authPool,ownerId,rt.config.ownerGoogleSub??""))return null;
  const key=env.NETLIFY_AI_GATEWAY_KEY,baseUrl=env.OPENAI_BASE_URL,apiKey=env.AWL_API_KEY;
  if(!key||!baseUrl||!apiKey||rt.config.modelBrainId!=="gpt-6.1-terra"||!env.AION_PRICE_VERSION)return null;
  // Refuse overridden provider base URLs. An explicit homologated URL is required.
  if(baseUrl!==env.AION_HOMOLOGATED_GATEWAY_URL)return null;
  const parse=(name:string)=>{
    const raw=env[name];if(!raw||!/^\d+$/.test(raw)||!Number.isSafeInteger(Number(raw))||Number(raw)<=0)throw Error("EXECUTOR_PRICE_CONFIG_REQUIRED");
    return Number(raw);
  };
  const price={version:env.AION_PRICE_VERSION,inputPerMillionMicros:parse("AION_INPUT_PRICE_MICROS"),outputPerMillionMicros:parse("AION_OUTPUT_PRICE_MICROS"),
    maxInputTokens:parse("AION_MAX_INPUT_TOKENS"),maxOutputTokens:parse("AION_MAX_OUTPUT_TOKENS")};
  const outputBudget=parse("AION_OUTPUT_BUDGET"),slotVersion="terra:"+price.version;
  if(outputBudget>price.maxOutputTokens)return null;
  const executor=new ChatExecutor(rt.authPool,netlifyIndependentJournal(),{environment:"production",ownerId,slotVersion,
    outputBudget,timeoutMs:120000,price,limits:rt.config.budget,homologated:true},
    permit=>new NetlifyGatewayBrain({baseUrl,key,modelId:"gpt-6.1-terra",slotVersion,price,homologated:true},permit));
  return {executor,outbox:new ChatOutbox(rt.authPool,"production"),send:makeNetlifyWakeSender({origin:rt.config.appOrigin,apiKey,enabled:true})};
}
