import {describe,expect,it} from "vitest";
import {readPlatformExecutorConfig} from "../../src/server/queue/platform-executor.js";
const config={NETLIFY_AI_GATEWAY_KEY:"test-key",OPENAI_BASE_URL:"https://provider.example.com/openai",NETLIFY_AI_GATEWAY_URL:"https://provider.example.com",AWL_API_KEY:"test-queue",AION_PRICE_VERSION:"test-v1",AION_INPUT_PRICE_MICROS:"1000000",AION_OUTPUT_PRICE_MICROS:"5000000",AION_MAX_INPUT_TOKENS:"8192",AION_MAX_OUTPUT_TOKENS:"1024",AION_OUTPUT_BUDGET:"1024"};
describe("chat and worker configuration",()=>{
  it("accepts the documented Gateway and matching execution limits",()=>{
    expect(readPlatformExecutorConfig("gpt-6.1-terra",config)).toMatchObject({outputBudget:1024,slotVersion:"terra:test-v1"});
  });
  it("rejects broken configuration before admitting durable chat work",()=>{
    for(const change of [{AWL_API_KEY:undefined},{NETLIFY_AI_GATEWAY_KEY:undefined},{AION_INPUT_PRICE_MICROS:"junk"},{AION_OUTPUT_BUDGET:"1025"},{AION_MAX_INPUT_TOKENS:"8191"}]){
      expect(readPlatformExecutorConfig("gpt-6.1-terra",{...config,...change})).toBeNull();
    }
  });
  it("does not silently substitute another chat model",()=>{
    expect(readPlatformExecutorConfig("gpt-6-luna",config)).toBeNull();
  });
});
