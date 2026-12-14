import {describe,expect,it} from "vitest";
import {quoteGatewaySearch,type GatewaySearchTariff} from "../../src/server/integrations/search/gateway-search-quote";
const tariff:GatewaySearchTariff={
  modelId:"fixture-model",slotVersion:"fixture-slot",pricingVersion:"fixture-rate",
  maxInitialInputTokens:100,maxInputTokensPerToolCall:600,maxOutputTokens:300,maxToolCalls:2,
  inputMicrousdPerMillion:2_000_001,outputMicrousdPerMillion:5_000_001,toolFeeMicrousdPerCall:700,
};
const plan={modelId:tariff.modelId,slotVersion:tariff.slotVersion,maxOutputTokens:100,maxToolCalls:2};
describe("Phase 5A planning only cost bound",()=>{
  it("covers maximum search context and every tool fee, rounding each token category upward",()=>{
    // 1300 input tokens → 2601 µUSD; 100 output → 501 µUSD; two calls → 1400 µUSD.
    expect(quoteGatewaySearch(tariff,plan)).toEqual({currency:"USD",maxCostMicrousd:4502,pricingVersion:"fixture-rate"});
  });
  it("rejects unpriced, stale-slot and substituted-model plans",()=>{
    expect(quoteGatewaySearch(null,plan)).toBeNull();
    expect(quoteGatewaySearch(tariff,{...plan,modelId:"substitute"})).toBeNull();
    expect(quoteGatewaySearch(tariff,{...plan,slotVersion:"different-slot"})).toBeNull();
    expect(quoteGatewaySearch({...tariff,pricingVersion:""},plan)).toBeNull();
  });
  it("rejects plans outside approved output or tool-call bounds",()=>{
    expect(quoteGatewaySearch(tariff,{...plan,maxToolCalls:3})).toBeNull();
    expect(quoteGatewaySearch(tariff,{...plan,maxOutputTokens:301})).toBeNull();
    expect(quoteGatewaySearch(tariff,{...plan,maxToolCalls:0})).toBeNull();
  });
  it("rejects invalid components and overflow instead of silently quoting free usage",()=>{
    for(const n of [0,NaN,Infinity,-1,1.5]){
      expect(quoteGatewaySearch({...tariff,maxInputTokensPerToolCall:n},plan)).toBeNull();
      expect(quoteGatewaySearch({...tariff,toolFeeMicrousdPerCall:n},plan)).toBeNull();
    }
    expect(quoteGatewaySearch({...tariff,toolFeeMicrousdPerCall:Number.MAX_SAFE_INTEGER},plan)).toBeNull();
  });
});
