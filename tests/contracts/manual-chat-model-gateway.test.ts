import {describe,expect,it,vi} from "vitest";
import {pinChatModel} from "../../src/shared/contracts/chat-model-selection.js";
import {NetlifyGatewayBrain} from "../../src/server/models/netlify-gateway.js";
import {manualChatReadyModes,manualChatSelectionRequired,readManualChatModelConfig} from "../../src/server/queue/manual-chat-model-config.js";
import type {BrainStepInput} from "../../src/server/models/brain-adapter.js";

const base="https://gateway.example.net";
const env:Record<string,string>={
  AION_MANUAL_CHAT_MODELS_ENABLED:"1",NETLIFY_AI_GATEWAY_URL:base,GOOGLE_GEMINI_BASE_URL:base+"/gemini",
  OPENAI_BASE_URL:base+"/openai",GEMINI_API_KEY:"gemini-test",NETLIFY_AI_GATEWAY_KEY:"openai-test",
};
for(const mode of ["CHAT","WORK","CODE","CODEX"]){
  const prefix="AION_CHAT_"+mode+"_";
  for(const [key,value] of Object.entries({PRICE_VERSION:"test",MAX_INPUT_TOKENS:"10000",MAX_OUTPUT_TOKENS:"100",
    INPUT_PRICE_MICROS:"100000",OUTPUT_PRICE_MICROS:"500000",OUTPUT_BUDGET:"100"}))env[prefix+key]=value;
}
const modes=["chat","work","code","codex"] as const;
const inputs=(slotVersion:string):BrainStepInput=>({operationId:"op-one",modelSlotVersion:slotVersion,
  inputMessages:[{role:"USER",text:"sample"}],responseMode:"CHAT_TEXT",tools:[],outputBudgetPerCall:100,timeoutMs:1000});
const gemini=(text:string)=>({usageMetadata:{promptTokenCount:20,candidatesTokenCount:4,thoughtsTokenCount:2,totalTokenCount:26},
  candidates:[{finishReason:"STOP",content:{parts:[{text:"private",thought:true},{text}]}}]});
describe("manual chat model gateway",()=>{
  it("requires a manual model even when zero modes are configured",()=>{
    const empty={APP_ENV:"production"};
    expect(manualChatReadyModes(empty)).toEqual([]);
    expect(manualChatSelectionRequired(empty,false)).toBe(true);
    expect(manualChatSelectionRequired({...empty,AION_MANUAL_CHAT_MODELS_ENABLED:"0"},false)).toBe(false);
    expect(manualChatSelectionRequired(empty,true)).toBe(false);
  });
  it.each(modes)("uses the exact selected route: %s",async mode=>{
    const selected=readManualChatModelConfig(pinChatModel(mode)!,env)!;
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json(selected.provider==="gemini"?gemini("Public answer"):
      {choices:[{message:{content:"Public answer"},finish_reason:"stop"}],usage:{prompt_tokens:20,completion_tokens:6}}));
    const permit=vi.fn(async()=>true);
    const brain=new NetlifyGatewayBrain({...selected,homologated:true},permit,fetcher);
    const result=await brain.generateStep(inputs(selected.slotVersion));
    expect(result).toMatchObject({status:"COMPLETE",contentSegments:[{text:"Public answer"}],usage:{input:20,output:6}});
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(permit).toHaveBeenCalledTimes(1);
    const [url,init]=fetcher.mock.calls[0]!;
    expect(init?.redirect).toBe("error");
    if(selected.provider==="gemini"){
      expect(String(url)).toBe(base+"/gemini/v1beta/models/"+selected.modelId+":generateContent");
      expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("gemini-test");
      expect(JSON.parse(String(init?.body))).toMatchObject({contents:[{role:"user",parts:[{text:"sample"}]}]});
    }else{
      expect(String(url)).toBe(base+"/openai/v1/chat/completions");
      expect(JSON.parse(String(init?.body))).toMatchObject({model:selected.modelId});
    }
  });
  it("separates readiness from selection and refuses invalid price and cross-origin routes",()=>{
    expect(manualChatReadyModes(env)).toEqual(modes);
    expect(manualChatReadyModes({...env,AION_CHAT_CODE_PRICE_VERSION:"",GOOGLE_GEMINI_BASE_URL:"https://other.example"})).toEqual(["codex"]);
    expect(manualChatReadyModes({...env,AION_MANUAL_CHAT_MODELS_ENABLED:"0"})).toEqual([]);
    const pin=pinChatModel("chat")!;
    expect(readManualChatModelConfig(pin,env)?.slotVersion).not.toBe(readManualChatModelConfig(pin,{...env,AION_CHAT_CHAT_OUTPUT_BUDGET:"50"})?.slotVersion);
  });
  it("uses the injected Netlify pair for the same Gemini model when the provider pair is absent",async()=>{
    const shared={...env,NETLIFY_AI_GATEWAY_URL:base+"/.netlify/ai/v1"};
    const fallback:Record<string,string>={...shared};
    delete fallback.GOOGLE_GEMINI_BASE_URL;
    delete fallback.GEMINI_API_KEY;
    expect(manualChatReadyModes(fallback)).toEqual(modes);
    const selected=readManualChatModelConfig(pinChatModel("chat")!,fallback)!;
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json(gemini("Resposta")));
    const brain=new NetlifyGatewayBrain({...selected,homologated:true},async()=>true,fetcher);
    expect((await brain.generateStep(inputs(selected.slotVersion))).status).toBe("COMPLETE");
    const [url,init]=fetcher.mock.calls[0]!;
    expect(String(url)).toBe(base+"/.netlify/ai/v1beta/models/gemini-3.8-flash:generateContent");
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("openai-test");
    expect(manualChatReadyModes({...fallback,NETLIFY_AI_GATEWAY_KEY:""})).toEqual([]);
    expect(manualChatReadyModes({...fallback,GOOGLE_GEMINI_BASE_URL:"https://other.example"})).toEqual(["codex"]);
  });
  it("never calls the network without the selected durable slot and permit",async()=>{
    const selected=readManualChatModelConfig(pinChatModel("chat")!,env)!;
    const network=vi.fn<typeof fetch>();
    const brain=new NetlifyGatewayBrain({...selected,homologated:true},vi.fn(async()=>false),network);
    expect((await brain.generateStep(inputs("another-slot"))).status).toBe("FAILED");
    expect((await brain.generateStep(inputs(selected.slotVersion))).status).toBe("FAILED");
    expect(network).not.toHaveBeenCalled();
  });
  it("does not retry or fall back after a native request without verifiable usage",async()=>{
    const selected=readManualChatModelConfig(pinChatModel("work")!,env)!;
    const network=vi.fn<typeof fetch>(async()=>Response.json({...gemini("text"),usageMetadata:null}));
    const brain=new NetlifyGatewayBrain({...selected,homologated:true},async()=>true,network);
    expect((await brain.generateStep(inputs(selected.slotVersion))).status).toBe("UNCERTAIN");
    expect(network).toHaveBeenCalledTimes(1);
  });
});

it.each([["sonnet56","claude-sonnet-5-6"],["opus56","claude-opus-5-6"]] as const)("routes %s through native Messages and preserves usage",async(mode,modelId)=>{
  const config={...env,ANTHROPIC_BASE_URL:base+"/anthropic"};
  for(const key of ["PRICE_VERSION","MAX_INPUT_TOKENS","MAX_OUTPUT_TOKENS","INPUT_PRICE_MICROS","OUTPUT_PRICE_MICROS","OUTPUT_BUDGET"]){
    Object.assign(config,{["AION_CHAT_"+mode.toUpperCase()+"_"+key]:env["AION_CHAT_CHAT_"+key]});
  }
  const pin=pinChatModel(mode)!;
  expect(readManualChatModelConfig(pin,{...config,ANTHROPIC_BASE_URL:"https://other.example"})).toBeNull();
  const selected=readManualChatModelConfig(pin,config)!;
  const fetcher=vi.fn<typeof fetch>(async()=>Response.json({id:"msg_fixture",role:"assistant",stop_reason:"end_turn",
    content:[{type:"text",text:"Resposta"}],usage:{input_tokens:20,output_tokens:6}}));
  const brain=new NetlifyGatewayBrain({...selected,homologated:true},async()=>true,fetcher);
  expect(await brain.generateStep(inputs(selected.slotVersion))).toMatchObject({
    status:"COMPLETE",contentSegments:[{text:"Resposta"}],usage:{input:20,output:6},
  });
  const [url,init]=fetcher.mock.calls[0]!;
  expect(String(url)).toBe(base+"/anthropic/v1/messages");
  expect(new Headers(init?.headers).get("x-api-key")).toBe("openai-test");
  expect(JSON.parse(String(init?.body))).toMatchObject({model:modelId,max_tokens:100,
    messages:[{role:"user",content:"sample"}]});
});
