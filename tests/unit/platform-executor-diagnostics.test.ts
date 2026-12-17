import {describe,expect,it} from "vitest";
import {platformExecutorConfigIssue,readPlatformExecutorConfig} from "../../src/server/queue/platform-executor-config.js";
const model="gpt-6.1-terra";
const base={
  NETLIFY_AI_GATEWAY_KEY:"fixture-gateway-key",
  NETLIFY_AI_GATEWAY_URL:"https://gateway.invalid",
  OPENAI_BASE_URL:"https://gateway.invalid/openai/v1",
  AWL_API_KEY:"fixture-awl-key-for-test",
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
    ["NETLIFY_AI_GATEWAY_URL","","GATEWAY_ROUTE"],
    ["AWL_API_KEY","","ASYNC_QUEUE"],
    ["AION_PRICE_VERSION","","PRICE_CONFIGURATION"],
    ["AION_OUTPUT_BUDGET","2048","PRICE_CONFIGURATION"],
  ])("maps %s to a fixed label without values", (key,value,label)=>{
    const env={...base,[key]:value};
    expect(platformExecutorConfigIssue(model,env)).toBe(label);
    expect(readPlatformExecutorConfig(model,env)).toBeNull();
  });
  it("uses the injected binding without forwarding a key to the unmatched override",()=>{
    const gateway=base.NETLIFY_AI_GATEWAY_URL+"/.netlify/ai/";
    const env={...base,NETLIFY_AI_GATEWAY_URL:gateway,OPENAI_BASE_URL:"https://different.invalid/v1"};
    expect(platformExecutorConfigIssue(model,env)).toBeNull();
    expect(readPlatformExecutorConfig(model,env)).toMatchObject({baseUrl:gateway,key:base.NETLIFY_AI_GATEWAY_KEY});
  });
  it("uses ready native chat without requiring unrelated AWL credentials",()=>{
    const native={...base,AWL_API_KEY:undefined,AION_ROUTINE_SWEEP_ENABLED:"1",AION_HOSTED_CHAT_RECOVERY_ENABLED:"1",
      AION_NATIVE_CHAT_BACKGROUND_KEY:"d".repeat(64)};
    expect(readPlatformExecutorConfig(model,native)).toMatchObject({transport:{kind:"native"}});
    expect(readPlatformExecutorConfig(model,{...native,AWL_API_KEY:base.AWL_API_KEY})).toMatchObject({transport:{kind:"native"}});
    expect(readPlatformExecutorConfig(model,{...native,AWL_API_KEY:base.AWL_API_KEY,AION_NATIVE_CHAT_BACKGROUND_ENABLED:"0"})).toMatchObject({transport:{kind:"awl"}});
    expect(platformExecutorConfigIssue(model,{...native,AION_NATIVE_CHAT_BACKGROUND_ENABLED:"0"})).toBe("ASYNC_QUEUE");
    expect(platformExecutorConfigIssue(model,{...native,AION_NATIVE_CHAT_BACKGROUND_ENABLED:"true"})).toBe("CHAT_TRANSPORT_CONFIG");
  });
  it("does not admit with an explicit native selection and unavailable recovery",()=>{
    const env={...base,AION_NATIVE_CHAT_BACKGROUND_ENABLED:"1",AION_ROUTINE_SWEEP_ENABLED:"1",
      AION_HOSTED_CHAT_RECOVERY_ENABLED:"1",AION_NATIVE_CHAT_BACKGROUND_KEY:"d".repeat(64)};
    expect(readPlatformExecutorConfig(model,env)).toMatchObject({transport:{kind:"native"}});
    expect(readPlatformExecutorConfig(model,{...env,AION_ROUTINE_SWEEP_ENABLED:"0"})).toMatchObject({transport:{kind:"native"}});
    for(const change of [{AION_HOSTED_CHAT_RECOVERY_ENABLED:"0"},
      {AION_NATIVE_CHAT_BACKGROUND_KEY:"invalid"}]){
      expect(platformExecutorConfigIssue(model,{...env,...change})).toBe("NATIVE_CHAT_RECOVERY");
      expect(readPlatformExecutorConfig(model,{...env,...change})).toBeNull();
    }
  });
  it("identifies an unsupported model without exposing its identifier",()=>{
    expect(platformExecutorConfigIssue("different-model",base)).toBe("MODEL_SELECTION");
  });
});

