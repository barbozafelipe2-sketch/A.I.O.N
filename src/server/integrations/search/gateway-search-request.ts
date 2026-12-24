import {quoteGatewaySearch,type GatewaySearchTariff} from "./gateway-search-quote";

const QUERY_MAX_BYTES=4096;
// Local conservative envelope allowance, not a provider tokenizer or proof
// of billable context. The exact slot and limits still require homologation.
const ENVELOPE_ALLOWANCE=2048;
type SearchPlan=Readonly<{
  modelId:string;
  slotVersion:string;
  maxOutputTokens:number;
  maxToolCalls:number;
}>;

type SearchRequest=Readonly<{
  model:string;
  input:string;
  tools:readonly [Readonly<{type:"web_search"}>];
  tool_choice:"required";
  max_output_tokens:number;
  max_tool_calls:number;
  store:false;
  stream:false;
  include:readonly ["web_search_call.action.sources"]|readonly ["web_search_call.action.sources","web_search_call.results"];
}>;

type PreparedSearch=
  | {status:"BLOCKED";reason:"INVALID_PUBLIC_QUERY"|"UNVERIFIED_LIMITS"|"INPUT_BUDGET_EXCEEDED"}
  | {status:"PREPARED";body:SearchRequest;quote:NonNullable<ReturnType<typeof quoteGatewaySearch>>};

/** Pure preparation only. The caller must supply just the explicitly approved
 * public query, not chat history, project context or attachment text.
 * This does not grant consent, authorize dispatch, or establish availability. */
export function prepareGatewaySearchRequest(
  approvedPublicQuery:unknown,
  plan:SearchPlan,
  tariff:GatewaySearchTariff|null,
):PreparedSearch{
  if(typeof approvedPublicQuery!=="string"||approvedPublicQuery.length>QUERY_MAX_BYTES||
    Array.from(approvedPublicQuery).some(character=>{
      const code=character.charCodeAt(0);
      return code<32||code===127;
    })){
    return {status:"BLOCKED",reason:"INVALID_PUBLIC_QUERY"};
  }
  const input=approvedPublicQuery.trim();
  if(!input||Buffer.byteLength(input,"utf8")>QUERY_MAX_BYTES){
    return {status:"BLOCKED",reason:"INVALID_PUBLIC_QUERY"};
  }

  const quote=quoteGatewaySearch(tariff,plan);
  if(!tariff||!quote)return {status:"BLOCKED",reason:"UNVERIFIED_LIMITS"};

  // Project an allowlisted body. No caller-defined tools, context, metadata,
  // URLs, account identifiers, or model parameters are spread into it.
  const body:SearchRequest={
    model:plan.modelId,input,tools:[{type:"web_search"}],tool_choice:"required",
    max_output_tokens:plan.maxOutputTokens,max_tool_calls:plan.maxToolCalls,
    store:false,stream:false,
    include:process.env.AION_SEARCH_PROVIDER_EXCERPTS==="1"?["web_search_call.action.sources","web_search_call.results"]:["web_search_call.action.sources"],
  };
  if(Buffer.byteLength(JSON.stringify(body),"utf8")+ENVELOPE_ALLOWANCE>tariff.maxInitialInputTokens){
    return {status:"BLOCKED",reason:"INPUT_BUDGET_EXCEEDED"};
  }
  return {status:"PREPARED",body,quote};
}
