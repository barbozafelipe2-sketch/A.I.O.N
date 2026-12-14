import {describe,expect,it} from "vitest";
import {platformExecutorConfigIssue,readPlatformExecutorConfig} from "../../src/server/queue/platform-executor-config.js";
const model="gpt-6.1-terra";
const base={
  NETLIFY_AI_GATEWAY_KEY:"synthetic-gateway-key",
  NETLIFY_AI_GATEWAY_URL:"https://gateway.invalid",
  OPENAI_BASE_URL:"https://gateway.invalid/openai/v1",
  AWL_API_KEY:"synthetic-queue-key",
  AION_PRICE_VERSION:"synthetic-price",
  AION_INPUT_PRICE_MICROS:"1000000",
  AION_OUTPUT_PRICE_MICROS:"5000000",
  AION_MAX_INPUT_TOKENS:"8192",
  AION_MAX_OUTPUT_TOKENS:"1024",
  AION_OUTPUT_BUDGET:"1024",
};
describe("private chat readiness diagnosis",()=>{
  it("accepts the canonical configuration with no diagnosis",()=>{
    expect(platformExecutorConfigIssue(model,base)).toBeNull();
    expect(readPlatformExecutorConfig(model,base)).toMatchObject({outputBudget:1024});
  });
  it.each([
    ["NETLIFY_AI_GATEWAY_KEY","","GATEWAY_CREDENTIAL"],
    ["OPENAI_BASE_URL","https://untrusted.invalid/openai/v1","GATEWAY_ROUTE"],
    ["AWL_API_KEY","","ASYNC_QUEUE"],
    ["AION_PRICE_VERSION","","PRICE_CONFIGURATION"],
    ["AION_OUTPUT_BUDGET","2048","PRICE_CONFIGURATION"],
  ])("maps %s to a fixed label without values", (key,value,label)=>{
    const env={...base,[key]:value};
    expect(platformExecutorConfigIssue(model,env)).toBe(label);
    expect(readPlatformExecutorConfig(model,env)).toBeNull();
  });
  it("identifies an unsupported model without exposing its identifier",()=>{
    expect(platformExecutorConfigIssue("different-model",base)).toBe("MODEL_SELECTION");
  });
});
