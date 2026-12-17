import {describe,expect,it,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {NetlifyGatewayBrain} from "../../src/server/models/netlify-gateway.js";
import type {BrainStepInput} from "../../src/server/models/brain-adapter.js";

const usage={prompt_tokens:10,completion_tokens:5};
function setup(choice:unknown,plain=true){
  const request=vi.fn<typeof fetch>(async()=>Response.json({id:"fixture",choices:[choice],usage}));
  const permit=vi.fn(async()=>true);
  const brain=new NetlifyGatewayBrain({baseUrl:"https://example.invalid",key:"test-only",modelId:"test",slotVersion:"test",homologated:true,
    price:{version:"test",inputPerMillionMicros:1000000,outputPerMillionMicros:2000000,maxInputTokens:8192,maxOutputTokens:1024}},permit,request);
  const input:BrainStepInput={operationId:randomUUID(),modelSlotVersion:"test",inputMessages:[{role:"USER",text:"Oi"}],tools:[],
    outputBudgetPerCall:128,timeoutMs:1000,...(plain?{responseMode:"CHAT_TEXT" as const}:{})};
  return {run:()=>brain.generateStep(input),request,permit};
}

describe("plain Gateway chat result",()=>{
  it.each([undefined,null])("preserves visible text without claiming completion when finish is %s",async finish_reason=>{
    const p=setup({message:{content:"Oi, tudo bem?"},finish_reason});
    expect(await p.run()).toMatchObject({status:"PARTIAL",finishReason:"UNKNOWN",
      proposals:[{kind:"RESPONSE",text:"Oi, tudo bem?",complete:false}],contentSegments:[{text:"Oi, tudo bem?"}],
      usage:{input:10,output:5},error:{code:"CHAT_PROVIDER_FINISH_MISSING",retryable:false}});
    expect(p.permit).toHaveBeenCalledTimes(1);
    expect(p.request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["length",{content:"   "},"LENGTH","CHAT_PROVIDER_LIMIT_NO_TEXT"],
    ["stop",{content:null},"UNKNOWN","CHAT_PROVIDER_NO_TEXT"],
    ["content_filter",{content:"fixture suppressed text"},"UNKNOWN","CHAT_PROVIDER_FILTERED"],
    ["stop",{content:"fixture suppressed text",refusal:"fixture refusal"},"UNKNOWN","CHAT_PROVIDER_FILTERED"],
    ["stop",{content:"invalid\0text"},"UNKNOWN","CHAT_PROVIDER_OUTPUT_INVALID"],
    ["unknown_vendor_reason",{content:"fixture suppressed text"},"UNKNOWN","CHAT_PROVIDER_FINISH_UNRECOGNIZED"],
    ["tool_calls",{content:"fixture mixed text"},"TOOL_PROPOSAL","CHAT_PROVIDER_TOOL_INVALID"],
  ])("records only a sanitized classification for %s without exposing a payload",async(finish_reason,message,finishReason,code)=>{
    const p=setup({message,finish_reason});
    expect(await p.run()).toMatchObject({status:"PARTIAL",finishReason,proposals:[],contentSegments:[],toolCalls:[],
      usage:{input:10,output:5},error:{code,retryable:false}});
    expect(p.request).toHaveBeenCalledTimes(1);
  });

  it("keeps explicit stop and visible length semantics",async()=>{
    const complete=setup({message:{content:"Olá"},finish_reason:"stop"});
    const partial=setup({message:{content:"Olá"},finish_reason:"length"});
    expect(await complete.run()).toMatchObject({status:"COMPLETE",finishReason:"STOP",contentSegments:[{text:"Olá"}]});
    expect(await partial.run()).toMatchObject({status:"PARTIAL",finishReason:"LENGTH",contentSegments:[{text:"Olá"}]});
  });

  it("does not weaken structured mission responses",async()=>{
    const p=setup({message:{content:"not a JSON result"},finish_reason:null},false);
    expect(await p.run()).toMatchObject({status:"PARTIAL",finishReason:"UNKNOWN",proposals:[],contentSegments:[]});
  });
});
