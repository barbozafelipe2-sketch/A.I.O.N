import {describe,expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {NetlifyGatewayBrain} from "../../src/server/models/netlify-gateway.js";
import type {BrainStepInput} from "../../src/server/models/brain-adapter.js";

function attempt(timeoutMs:number){
  const permit=vi.fn(async()=>true);
  const request=vi.fn<typeof fetch>(async()=>Response.json({id:"simulated",choices:[{message:{content:"Resposta de teste"},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:5}}));
  const brain=new NetlifyGatewayBrain({
    baseUrl:"https://example.invalid",key:"test-only",modelId:"test",slotVersion:"test",homologated:true,
    price:{version:"test",inputPerMillionMicros:1000000,outputPerMillionMicros:2000000,maxInputTokens:8192,maxOutputTokens:1024}
  },permit,request);
  const input:BrainStepInput={operationId:randomUUID(),modelSlotVersion:"test",inputMessages:[{role:"USER",text:"Oi"}],tools:[],outputBudgetPerCall:128,timeoutMs,responseMode:"CHAT_TEXT"};
  return {run:()=>brain.generateStep(input),permit,request};
}

describe("native worker provider timeout",()=>{
  it("accepts a five-minute request and makes a single metered call",async()=>{
    const probe=attempt(300_000);
    const result=await probe.run();
    expect(probe.permit).toHaveBeenCalledTimes(1);
    expect(probe.request).toHaveBeenCalledTimes(1);
    expect(probe.request.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(result.usage).toMatchObject({input:10,output:5});
  });
  it("rejects over-budget runtime before authorizing or contacting the provider",async()=>{
    const probe=attempt(600_001);
    expect(await probe.run()).toMatchObject({status:"FAILED"});
    expect(probe.permit).not.toHaveBeenCalled();
    expect(probe.request).not.toHaveBeenCalled();
  });
});
