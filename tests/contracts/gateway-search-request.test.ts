import {describe,expect,it,vi} from "vitest";
import {prepareGatewaySearchRequest} from "../../src/server/integrations/search/gateway-search-request";
import {quoteGatewaySearch,type GatewaySearchTariff} from "../../src/server/integrations/search/gateway-search-quote";

const plan={modelId:"synthetic-search-model",slotVersion:"fixture-v1",maxOutputTokens:300,maxToolCalls:1};
const tariff:GatewaySearchTariff={modelId:plan.modelId,slotVersion:plan.slotVersion,
  pricingVersion:"synthetic-prices-v1",maxInitialInputTokens:8192,maxInputTokensPerToolCall:500,
  maxOutputTokens:500,maxToolCalls:2,inputMicrousdPerMillion:100,
  outputMicrousdPerMillion:200,toolFeeMicrousdPerCall:1000};

describe("F05A requests are prepared locally without transport",()=>{
  it("builds a fixed, bounded search-only request and does not call the network",()=>{
    const network=vi.spyOn(globalThis,"fetch");
    try{
      const unrelated={history:["private conversation"],tools:[{type:"external-tool"}],metadata:{owner:"private"}};
      const result=prepareGatewaySearchRequest("  Museu de arte em Miami  ",{...plan,...unrelated},tariff);
      expect(result).toEqual({status:"PREPARED",quote:quoteGatewaySearch(tariff,plan),body:{
        model:plan.modelId,input:"Museu de arte em Miami",tools:[{type:"web_search"}],
        tool_choice:"required",max_output_tokens:300,max_tool_calls:1,store:false,stream:false,include:["web_search_call.action.sources"],
      }});
      expect(network).not.toHaveBeenCalled();
    }finally{network.mockRestore();}
  });
  it("rejects empty, structured, control-character and oversized UTF-8 input",()=>{
    for(const query of ["  ",{text:"weather"},"hello\u0000world","é".repeat(2049)]){
      expect(prepareGatewaySearchRequest(query,plan,tariff)).toEqual({status:"BLOCKED",reason:"INVALID_PUBLIC_QUERY"});
    }
  });
  it("blocks mismatched slots, absent tariffs and limits above the configured cap",()=>{
    expect(prepareGatewaySearchRequest("weather",plan,null)).toEqual({status:"BLOCKED",reason:"UNVERIFIED_LIMITS"});
    for(const bad of [{...plan,modelId:"wrong"},{...plan,slotVersion:"old"},{...plan,maxToolCalls:3},
      {...plan,maxOutputTokens:501}]){
      expect(prepareGatewaySearchRequest("weather",bad,tariff)).toEqual({status:"BLOCKED",reason:"UNVERIFIED_LIMITS"});
    }
  });
  it("counts the serialized envelope and UTF-8 bytes towards the input cap",()=>{
    const tight={...tariff,maxInitialInputTokens:2300};
    expect(prepareGatewaySearchRequest("weather",plan,tight).status).toBe("PREPARED");
    expect(prepareGatewaySearchRequest("東京".repeat(30),plan,tight)).toEqual({status:"BLOCKED",reason:"INPUT_BUDGET_EXCEEDED"});
  });
});
