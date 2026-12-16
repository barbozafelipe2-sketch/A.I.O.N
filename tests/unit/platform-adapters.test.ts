import {randomUUID} from "node:crypto";
import {describe,expect,it,vi} from "vitest";
import {PrivateObjectStore} from "../../src/server/storage/private-object-store.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {NetlifyGatewayBrain} from "../../src/server/models/netlify-gateway.js";
import type {BrainStepInput} from "../../src/server/models/brain-adapter.js";

describe("private blobs and independent journal contracts",()=>{
  it("keeps objects immutable, scoped and integrity checked",async()=>{
    const data=new Map<string,ArrayBuffer>();
    const driver={get:async(k:string)=>data.get(k)??null,set:async(k:string,v:ArrayBuffer)=>{if(data.has(k))return {modified:false};data.set(k,v);return {modified:true};}};
    const store=new PrivateObjectStore(driver,1024);
    const scope={userId:randomUUID(),objectId:randomUUID(),partNo:1},bytes=new TextEncoder().encode("private");
    const saved=await store.put(scope,bytes);expect(await store.put(scope,bytes)).toEqual(saved);
    expect(await store.read({...scope,userId:randomUUID()},saved.sha256)).toBeNull();
    data.set(saved.ref,new TextEncoder().encode("tampered").buffer);
    await expect(store.read(scope,saved.sha256)).rejects.toThrow("OBJECT_INTEGRITY");
  });
  it("replays an identical journal intent once and rejects a conflicting one",async()=>{
    const data=new Map<string,string>();
    const driver={get:async(k:string)=>data.get(k)??null,set:async(k:string,v:string)=>{if(data.has(k))return {modified:false};data.set(k,v);return {modified:true};},list:async()=>({blobs:[...data.keys()].map(key=>({key}))})};
    const a=new BlobJournal(driver),b=new BlobJournal(driver);
    const input={operationId:randomUUID(),attemptNo:1,maxCostMicrousd:50,recordedAt:100,metadata:{reservationId:randomUUID()}};
    const results=await Promise.all([a.appendIntent(input),b.appendIntent({...input,recordedAt:101})]);
    expect(results[0]).toEqual(results[1]);expect(data.size).toBe(1);
    await expect(b.appendIntent({...input,maxCostMicrousd:51})).rejects.toThrow("JOURNAL_CONFLICT");
    await expect(b.appendReceipt({operationId:randomUUID(),attemptNo:1,state:"CONFIRMED",recordedAt:102})).rejects.toThrow("JOURNAL_INTENT_REQUIRED");
    await a.appendReceipt({operationId:input.operationId,attemptNo:1,state:"UNCERTAIN",recordedAt:102});
    expect(await b.listSince(0)).toHaveLength(2);
  });
});
describe("Gateway provider boundary",()=>{
  const config={baseUrl:"https://gateway.example.test",key:"fixture-only",modelId:"gpt-6.1-terra",slotVersion:"fixture-v1",homologated:true,
    price:{version:"fixture-price",inputPerMillionMicros:1000000,outputPerMillionMicros:2000000,maxInputTokens:10000,maxOutputTokens:1000}};
  const input:BrainStepInput={operationId:randomUUID(),modelSlotVersion:"fixture-v1",inputMessages:[{role:"USER",text:"test"}],tools:[],outputBudgetPerCall:100,timeoutMs:1000};
  it("never calls the network without homologation and a permit",async()=>{
    const net=vi.fn<typeof fetch>();
    const blocked=new NetlifyGatewayBrain({...config,homologated:false},async()=>true,net);
    expect((await blocked.generateStep(input)).status).toBe("FAILED");
    const denied=new NetlifyGatewayBrain(config,async()=>false,net);
    expect((await denied.generateStep(input)).status).toBe("FAILED");expect(net).not.toHaveBeenCalled();
  });
  it.each([[429,"PROVIDER_RATE_LIMIT_UNCERTAIN"],[502,"PROVIDER_UPSTREAM_UNCERTAIN"],
    [504,"PROVIDER_TIMEOUT_UNCERTAIN"],[403,"PROVIDER_REJECTED_UNCERTAIN"]] as const)(
    "classifies provider HTTP %s without reissuing the call",async(status,code)=>{
      const net=vi.fn<typeof fetch>().mockResolvedValue(new Response("private fixture", {status}));
      const adapter=new NetlifyGatewayBrain(config,async()=>true,net);
      const result=await adapter.generateStep(input);
      expect(result).toMatchObject({status:"UNCERTAIN",error:{code,retryable:false}});
      expect(JSON.stringify(result)).not.toContain("private fixture");
      expect(net).toHaveBeenCalledTimes(1);
    });
  it("classifies the local deadline while keeping the outcome uncertain",async()=>{
    const keepAlive=setTimeout(()=>{},500);
    const net=vi.fn<typeof fetch>().mockImplementation(async(_url,opts)=>new Promise<Response>((_resolve,reject)=>{
      const signal=opts?.signal;
      if(!signal){reject(Error("missing signal"));return;}
      if(signal.aborted){reject(signal.reason);return;}
      signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
    }));
    try{
      const adapter=new NetlifyGatewayBrain(config,async()=>true,net);
      expect(await adapter.generateStep({...input,timeoutMs:20})).toMatchObject({
        status:"UNCERTAIN",error:{code:"PROVIDER_TIMEOUT_UNCERTAIN",retryable:false}});
      expect(net).toHaveBeenCalledTimes(1);
    }finally{clearTimeout(keepAlive);}
  });
  it("sends once, preserves usage and never retries an uncertain call",async()=>{
    const response={id:"fixture-response",choices:[{message:{content:JSON.stringify({proposals:[{kind:"RESPONSE",text:"done",complete:true}]})},finish_reason:"stop"}],usage:{prompt_tokens:12,completion_tokens:3}};
    const net=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(response)).mockRejectedValueOnce(Error("lost response"));
    const adapter=new NetlifyGatewayBrain(config,async()=>true,net);
    const result=await adapter.generateStep(input);expect(result.status).toBe("COMPLETE");expect(result.usage?.input).toBe(12);expect(result.usage?.reasoning).toBeUndefined();
    expect((await adapter.generateStep({...input,operationId:randomUUID()})).status).toBe("UNCERTAIN");expect(net).toHaveBeenCalledTimes(2);
  });
});
