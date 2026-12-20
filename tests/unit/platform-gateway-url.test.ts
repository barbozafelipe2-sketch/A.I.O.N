import {describe,expect,it} from "vitest";
import {platformOpenAiGatewayUrl} from "../../src/server/queue/platform-executor-config.js";

const gateway="https://gateway.example.test";
describe("Netlify OpenAI gateway composition",()=>{
  it("uses the official injected origin without a manually duplicated URL",()=>{
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:gateway+"/openai",NETLIFY_AI_GATEWAY_URL:gateway})).toBe(gateway+"/openai");
  });
  it("uses the trusted injected endpoint if the OpenAI-specific override is missing or unrelated",()=>{
    const injected=gateway+"/.netlify/ai/";
    expect(platformOpenAiGatewayUrl({NETLIFY_AI_GATEWAY_URL:injected})).toBe(injected);
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:"https://other.example.test",NETLIFY_AI_GATEWAY_URL:injected})).toBe(injected);
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:gateway})).toBeNull();
  });
  it("still enforces an explicitly configured exact pin",()=>{
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:gateway+"/openai",AION_HOMOLOGATED_GATEWAY_URL:gateway})).toBeNull();
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:gateway,AION_HOMOLOGATED_GATEWAY_URL:gateway})).toBe(gateway);
    expect(platformOpenAiGatewayUrl({NETLIFY_AI_GATEWAY_URL:gateway,AION_HOMOLOGATED_GATEWAY_URL:gateway})).toBe(gateway);
    expect(platformOpenAiGatewayUrl({NETLIFY_AI_GATEWAY_URL:gateway+"/other",AION_HOMOLOGATED_GATEWAY_URL:gateway})).toBeNull();
  });
  it("never uses non-HTTPS or credential-bearing endpoints",()=>{
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:"http://gateway.example.test",NETLIFY_AI_GATEWAY_URL:gateway})).toBe(gateway);
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:"https://name@gateway.example.test",NETLIFY_AI_GATEWAY_URL:gateway})).toBe(gateway);
    for(const bad of ["http://gateway.example.test","https://name@gateway.example.test",gateway+"?token=foo",gateway+"#frag"]){
      expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:gateway,NETLIFY_AI_GATEWAY_URL:bad})).toBeNull();
    }
  });
});
