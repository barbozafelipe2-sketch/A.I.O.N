import { z } from "zod";
import {platformOpenAiGatewayUrl} from "../../queue/platform-executor-config.js";
import {nativeChatTransportReady} from "../../queue/native-chat-transport.js";
import {productionFeature} from "../../config/production-feature.js";
import type { GatewaySearchTariff } from "./gateway-search-quote.js";
import { logEvent } from "../../observability/log.js";
import { completedPublicSearch,projectGatewaySearchResponse,projectGatewaySynthesis } from "./gateway-response.js";
import type { reserveSearch } from "./accounting.js";

const positive=z.number().int().safe().positive();
const tariffSchema=z.object({
  modelId:z.string().min(1).max(128),slotVersion:z.string().min(1).max(80),
  pricingVersion:z.string().min(1).max(80),maxInitialInputTokens:positive,
  maxInputTokensPerToolCall:positive,maxOutputTokens:positive.max(16384),maxToolCalls:positive.max(8),
  inputMicrousdPerMillion:positive,outputMicrousdPerMillion:positive,toolFeeMicrousdPerCall:positive,
}).strict();

export function searchConfig(_chatModel:string|undefined,env=process.env){
  const gateway=platformOpenAiGatewayUrl(env);
  const native=nativeChatTransportReady(env);
  const legacyChecklist=env.AION_SEARCH_HOMOLOGATED==="1"&&env.AION_GATEWAY_HOMOLOGATED==="1"&&
    env.AION_JOURNAL_HOMOLOGATED==="1"&&productionFeature(env,"AION_PAID_DISPATCH_HOMOLOGATED");
  if(!productionFeature(env,"AION_SEARCH_ENABLED")||(!native&&!legacyChecklist)||
    (native?!productionFeature(env,"AION_EXECUTOR_ENABLED"):env.AION_EXECUTOR_ENABLED!=="1")||
    env.APP_ENV!=="production"||env.SITE_NAME!=="aion-agent"||!gateway||
    !env.NETLIFY_AI_GATEWAY_KEY||!env.AION_SEARCH_TARIFF)return null;
  try{
    const endpoint=new URL(gateway);
    if(endpoint.protocol!=="https:"||endpoint.username||endpoint.password||endpoint.hash||endpoint.search)return null;
    endpoint.pathname=endpoint.pathname.replace(/\/$/,"").replace(/\/v1$/,"")+"/v1/responses";
    const tariff=tariffSchema.parse(JSON.parse(env.AION_SEARCH_TARIFF));
    if((env.AION_SEARCH_MODEL_ID!==undefined&&tariff.modelId!==env.AION_SEARCH_MODEL_ID)||tariff.pricingVersion!==(env.AION_SEARCH_PRICE_VERSION??env.AION_PRICE_VERSION)||
      tariff.slotVersion!=="terra:"+tariff.pricingVersion)return null;
    return {endpoint,key:env.NETLIFY_AI_GATEWAY_KEY,tariff};
  }catch{return null;}
}
export type SearchConfig=NonNullable<ReturnType<typeof searchConfig>>;
const usage=z.object({
  status:z.literal("completed"),
  usage:z.object({input_tokens:positive,output_tokens:positive}),
  output:z.array(z.object({type:z.enum(["web_search_call","message","reasoning"]),status:z.string().optional()})).max(64),
});
function estimate(body:unknown,t:GatewaySearchTariff){
  const result=usage.safeParse(body);
  if(!result.success)return null;
  const calls=result.data.output.filter(o=>o.type==="web_search_call");
  if(!calls.length||calls.some(c=>c.status!=="completed"))return null;
  const fee=(n:number,rate:number)=>(BigInt(n)*BigInt(rate)+999999n)/1000000n;
  const amount=fee(result.data.usage.input_tokens,t.inputMicrousdPerMillion)+
    fee(result.data.usage.output_tokens,t.outputMicrousdPerMillion)+BigInt(calls.length)*BigInt(t.toolFeeMicrousdPerCall);
  return amount>BigInt(Number.MAX_SAFE_INTEGER)?null:Number(amount);
}

// Exactly one POST. Unknown usage or ambiguous network state must never imply a free operation.
export async function requestSources(cfg:SearchConfig,permit:Awaited<ReturnType<typeof reserveSearch>>){
  const started=performance.now();
  const audit=(outcome:string)=>logEvent({requestId:permit.ref.operationId,event:"search.gateway.provider",outcome,
    durationMs:Math.round(performance.now()-started)});
  audit("DISPATCHED");
  const response=await fetch(cfg.endpoint,{method:"POST",redirect:"error",credentials:"omit",
    headers:{authorization:"Bearer "+cfg.key,"content-type":"application/json"},
    body:JSON.stringify(permit.body),signal:AbortSignal.timeout(15000)}).catch((error:unknown)=>{
      audit(error instanceof Error&&(error.name==="TimeoutError"||error.name==="AbortError")?"TIMEOUT":"TRANSPORT_ERROR");
      throw error;
    });
  audit("HTTP_"+response.status);
  if(response.status!==200||!response.body){await response.body?.cancel();throw Error("GATEWAY_UNCONFIRMED");}
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];
  let size=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.length;
      if(size>1048576)throw Error("SEARCH_RESPONSE_LIMIT");
      chunks.push(value);
    }
  }finally{await reader.cancel();}
  const body:unknown=JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(Buffer.concat(chunks)));
  const evidence=projectGatewaySearchResponse({httpStatus:200,body,observedAt:new Date().toISOString()});
  audit(completedPublicSearch(body)?(evidence.status==="SOURCES_AVAILABLE"?"SEARCH_CONFIRMED_WITH_SOURCES":"SEARCH_CONFIRMED_WITHOUT_USABLE_SOURCES"):"SEARCH_NOT_CONFIRMED");
  return {cost:estimate(body,cfg.tariff),evidence,synthesis:projectGatewaySynthesis(body,evidence)};
}
