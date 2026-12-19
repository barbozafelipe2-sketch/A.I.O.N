import { describe, expect, it } from "vitest";
import { makeChatAdmission } from "../../src/server/chat/admission.js";

const requestId="00000000-0000-4000-8000-000000000001";
const model={version:1,mode:"work",modelId:"gemini-4-hydrogen",provider:"gemini"};
const request=(data:Record<string,unknown>)=>new Request("https://aion.invalid/api/v1/chat/messages",{
  method:"POST",headers:{"content-type":"application/json"},
  body:JSON.stringify({clientMessageId:requestId,text:"Analyze this",...data})
});
function harness(ready?:boolean) {
  let previous:Record<string,unknown>|undefined;
  let allow=ready;
  const inserts:unknown[][]=[];
  const queries:string[]=[];
  const client={
    release(){},
    async query<T>(sql:string,args:unknown[]=[]):Promise<{rows:T[]}> {
      queries.push(sql);
      if(sql.includes("SELECT id FROM conversations"))return {rows:[{id:"chat"} as T]};
      if(sql.includes("SELECT payload_hash, response_ref FROM api_idempotency"))return {rows:previous?[previous as T]:[]};
      if(sql.includes("INSERT INTO messages"))return {rows:[{id:"message",seq:1,created_at:new Date(0)} as T]};
      if(sql.includes("INSERT INTO tasks")){inserts.push(args);return {rows:[{id:"task"} as T]};}
      if(sql.includes("INSERT INTO api_idempotency"))previous={payload_hash:args[3],response_ref:args[4]};
      return {rows:[]};
    }
  };
  const handle=(enable=ready!==undefined)=>makeChatAdmission({pool:{connect:async()=>client},
    authenticate:async()=>({userId:"owner",csrfValid:true}),
    ...(enable?{selectedModelAvailable:()=>allow===true?"proof-route-v1":null}:{})});
  return {handle,disable:()=>{allow=false},inserts,queries};
}
describe("chat admission manual model candidate",()=>{
  it("pins explicit selection to the receipt and durable task; never switches on retries",async()=>{
    const h=harness(true);
    const f=h.handle();
    const first=await f(request({modelMode:"work"}));
    expect(first.status).toBe(202);
    expect(await first.json()).toMatchObject({selectedModel:model});
    expect(JSON.parse(String(h.inserts[0]?.[3]))).toMatchObject({selectedModel:model,modelRouteVersion:"proof-route-v1"});
    h.disable();
    const same=await f(request({modelMode:"work"}));
    expect(same.status).toBe(202);
    expect(same.headers.get("x-aion-internal-replay")).toBe("1");
    expect((await f(request({modelMode:"chat"}))).status).toBe(409);
    expect((await f(request({}))).status).toBe(409);
    expect(h.inserts).toHaveLength(1);
  });
  it("refuses new missing, forged and unavailable choices without inserting a task",async()=>{
    const h=harness(false);
    const f=h.handle();
    const responses=await Promise.all([f(request({})),f(request({modelMode:"gpt-6-luna"})),f(request({modelMode:"chat"}))]);
    expect(responses.map(x=>x.status)).toEqual([422,400,503]);
    expect(await Promise.all(responses.map(x=>x.json()))).toEqual([
      {code:"CHAT_MODEL_REQUIRED"},{code:"INVALID_CHAT_MODEL"},{code:"CHAT_MODEL_UNAVAILABLE"},
    ]);
    expect(h.inserts).toHaveLength(0);
  });
  it("preserves legacy receipt and replay, but not an explicit model on a legacy-only worker",async()=>{
    const h=harness(true);
    const old=await h.handle(false)(request({}));
    expect(old.status).toBe(202);
    expect(await old.json()).not.toHaveProperty("selectedModel");
    expect((await h.handle(true)(request({}))).headers.get("x-aion-internal-replay")).toBe("1");
    const legacy=harness();
    expect((await legacy.handle()(request({modelMode:"chat"}))).status).toBe(503);
    expect(legacy.inserts).toHaveLength(0);
  });
});
