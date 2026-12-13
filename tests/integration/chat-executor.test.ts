import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {ChatExecutor} from "../../src/server/queue/chat-executor.js";
import {ChatOutbox} from "../../src/server/queue/outbox.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {parseBrainStepResult,type BrainAdapter} from "../../src/server/models/brain-adapter.js";
const enabled=process.env.AION_AUTH_DB_TEST==="1",url=process.env.DATABASE_URL;
if(enabled&&url!=="postgres://postgres:ci-password@localhost:5432/aion_ci")throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>Pool};
let db:Pool;
const owner=randomUUID(),price={version:"fixture-price",inputPerMillionMicros:1000000,outputPerMillionMicros:2000000};
const blobs=new Map<string,string>();
let failReceipt=true,calls=0,continuation=false,chunking=false;
const inputs:string[][]=[];
const driver={get:async(k:string)=>blobs.get(k)??null,set:async(k:string,v:string)=>{
  if(failReceipt&&JSON.parse(v).kind==="RECEIPT")throw Error("fixture interruption before receipt");
  if(blobs.has(k))return {modified:false};blobs.set(k,v);return {modified:true};
},list:async()=>({blobs:[...blobs.keys()].map(key=>({key}))})};
const journal=new BlobJournal(driver);
const cfg={environment:"test" as const,ownerId:owner,slotVersion:"fixture",outputBudget:100,timeoutMs:1000,price,
  limits:{dailyLimitMicrousd:1000,monthlyLimitMicrousd:1000,missionLimitMicrousd:1000},homologated:true};
function executor(pool:AuthPool){
  return new ChatExecutor(pool,journal,{...cfg,autoContinue:continuation,autoChunk:chunking,contextBytes:chunking?8192:24000,limits:chunking?{dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:10000}:cfg.limits},permit=>({
    getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
    estimateMaxCost:async()=>({currency:"USD",maximumMicros:100}),
    normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
    generateStep:async input=>{
      if(!await permit({operationId:input.operationId,maxCostMicrousd:100,pricingVersion:price.version}))throw Error("denied");
      calls++;inputs.push(input.inputMessages.map(m=>m.text));
      const part=continuation&&!chunking&&!input.inputMessages.some(m=>m.text==="First committed part.");
      const text=chunking?(input.inputMessages[0]?.text.startsWith("AION ANSWER")?"Answer after all chunks":"Digest "+calls):part?"First committed part.":continuation?"Second committed part.":"[Fixture] Answer";
      return parseBrainStepResult(input.operationId,{operationId:input.operationId,status:part?"PARTIAL":"COMPLETE",
        proposals:[{kind:"RESPONSE",text,complete:!part}],contentSegments:[{text}],
        toolCalls:[],finishReason:part?"LENGTH":"STOP",usage:{input:10,output:5},startedAt:new Date().toISOString()});
    }
  } satisfies BrainAdapter));
}
describe.runIf(enabled)("Durable chat executor: no provider network",()=>{
  beforeAll(async()=>{db=new Pg({connectionString:url!});
    await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Fixture','ACTIVE')",[owner,owner]);
    await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,control_epoch,changed_by) VALUES($1,true,1,'fixture')",[owner]);
  });
  afterAll(async()=>{if(db)await db.end();});
  it("recovers staged output after receipt failure, never repeats the model or charge",async()=>{
    const accept=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
    const res=await accept(new Request("https://example.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({clientMessageId:randomUUID(),text:"fixture"})}));
    expect(res.status).toBe(202);
    const {taskId}=await res.json() as {taskId:string};
    const outbox=new ChatOutbox(db,"test"),claim=await outbox.claim(owner);
    expect(claim?.wake.taskId).toBe(taskId);
    const a=executor(db);
    expect(await a.consume({...claim!.wake,expectedVersion:2})).toBe("STALE");
    const results=await Promise.all([a.consume(claim!.wake),a.consume(claim!.wake)]);
    expect(results.sort()).toEqual(["RECONCILING","STALE"]);expect(calls).toBe(1);
    const restarted=new Pg({connectionString:url!});
    try{
      failReceipt=false;
      const b=executor(restarted);
      const recovered=await Promise.all([b.recover(taskId),b.recover(taskId)]);
      expect(recovered.sort()).toEqual(["ALREADY_COMMITTED","COMPLETED"]);
      expect(await b.consume(claim!.wake)).toBe("STALE");expect(calls).toBe(1);
      const {rows:[r]}=await db.query<{status:string;n:number;cost:string}>("SELECT t.status,(SELECT count(*)::int FROM messages WHERE user_id=t.user_id AND reply_to_id=t.source_message_id) AS n,(SELECT sum(amount_microusd) FROM cost_ledger WHERE user_id=t.user_id) AS cost FROM tasks t WHERE t.id=$1",[taskId]);
      expect(r?.status).toBe("COMPLETED");expect(r?.n).toBe(1);expect(Number(r?.cost)).toBe(20);
    }finally{await restarted.end();}
  });
  it("continues a length-limited reply in the same generation without repeating committed text",async()=>{
    continuation=true;failReceipt=false;
    const accept=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
    const res=await accept(new Request("https://example.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clientMessageId:randomUUID(),text:"Continue this long answer"})}));
    expect(res.status).toBe(202);const {taskId}=await res.json() as {taskId:string};
    const outbox=new ChatOutbox(db,"test"),first=await outbox.claim(owner),a=executor(db);
    expect(first?.wake.taskId).toBe(taskId);
    expect(await a.consume(first!.wake)).toBe("CONTINUE_QUEUED");
    const second=await outbox.claim(owner);expect(second?.wake.taskId).toBe(taskId);
    expect(await a.consume(first!.wake)).toBe("STALE");expect(await a.consume(second!.wake)).toBe("COMPLETED");
    expect(inputs.at(-1)).toContain("First committed part.");
    const {rows:[r]}=await db.query<{result_ref:string;status:string}>("SELECT result_ref,status FROM tasks WHERE id=$1",[taskId]);
    expect(r?.status).toBe("COMPLETED");
    const {rows:s}=await db.query<{segment_no:number;content_text:string}>("SELECT segment_no,content_text FROM message_segments WHERE user_id=$1 AND message_id=$2 ORDER BY segment_no",[owner,r!.result_ref]);
    expect(s).toEqual([{segment_no:1,content_text:"First committed part."},{segment_no:2,content_text:"\nSecond committed part."}]);
  });

  it("maps every original byte, consolidates bounded digests and projects only the final answer",async()=>{
    continuation=false;chunking=true;failReceipt=false;
    const original="0123456789".repeat(1000)+"🦉end";
    const before=inputs.length;
    const accept=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
    const res=await accept(new Request("https://example.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clientMessageId:randomUUID(),text:original})}));
    expect(res.status).toBe(202);const {taskId}=await res.json() as {taskId:string};
    const outbox=new ChatOutbox(db,"test"),a=executor(db);
    let outcome:string="CONTINUE_QUEUED",rounds=0;
    while(outcome==="CONTINUE_QUEUED"&&rounds++<100){
      const claim=await outbox.claim(owner);expect(claim?.wake.taskId).toBe(taskId);
      outcome=await a.consume(claim!.wake);
    }
    expect(outcome).toBe("COMPLETED");
    const seen=inputs.slice(before).filter(m=>m[0]?.startsWith("AION MAP")).map(m=>m[1]).join("");
    expect(seen).toBe(original);
    const {rows:[r]}=await db.query<{n:number;status:string;result_ref:string}>("SELECT t.status,t.result_ref,(SELECT count(*)::int FROM messages WHERE user_id=t.user_id AND reply_to_id=t.source_message_id) AS n FROM tasks t WHERE t.id=$1",[taskId]);
    expect(r?.status).toBe("COMPLETED");expect(r?.n).toBe(1);
    const {rows:[segment]}=await db.query<{content_text:string}>("SELECT content_text FROM message_segments WHERE user_id=$1 AND message_id=$2",[owner,r!.result_ref]);
    expect(segment?.content_text).toBe("Answer after all chunks");
  },30000);

});
