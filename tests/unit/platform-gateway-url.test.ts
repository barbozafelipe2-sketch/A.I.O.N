import {describe,expect,it} from "vitest";
import {platformOpenAiGatewayUrl} from "../../src/server/queue/platform-executor.js";

const gateway="https://gateway.example.test";
describe("Netlify OpenAI gateway composition",()=>{
  it("uses the official injected origin without a manually duplicated URL",()=>{
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:gateway+"/openai",NETLIFY_AI_GATEWAY_URL:gateway})).toBe(gateway+"/openai");
  });
  it("rejects missing injected authority and unrelated project overrides",()=>{
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:gateway})).toBeNull();
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:"https://other.example.test",NETLIFY_AI_GATEWAY_URL:gateway})).toBeNull();
  });
  it("still enforces an explicitly configured exact pin",()=>{
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:gateway+"/openai",AION_HOMOLOGATED_GATEWAY_URL:gateway})).toBeNull();
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:gateway,AION_HOMOLOGATED_GATEWAY_URL:gateway})).toBe(gateway);
  });
  it("rejects non-HTTPS and credential-bearing endpoints",()=>{
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:"http://gateway.example.test",NETLIFY_AI_GATEWAY_URL:gateway})).toBeNull();
    expect(platformOpenAiGatewayUrl({OPENAI_BASE_URL:"https://name@gateway.example.test",NETLIFY_AI_GATEWAY_URL:gateway})).toBeNull();
  });
});
