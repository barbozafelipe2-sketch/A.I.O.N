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
let failReceipt=true,calls=0;
const driver={get:async(k:string)=>blobs.get(k)??null,set:async(k:string,v:string)=>{
  if(failReceipt&&JSON.parse(v).kind==="RECEIPT")throw Error("fixture interruption before receipt");
  if(blobs.has(k))return {modified:false};blobs.set(k,v);return {modified:true};
},list:async()=>({blobs:[...blobs.keys()].map(key=>({key}))})};
const journal=new BlobJournal(driver);
const cfg={environment:"test" as const,ownerId:owner,slotVersion:"fixture",outputBudget:100,timeoutMs:1000,price,
  limits:{dailyLimitMicrousd:1000,monthlyLimitMicrousd:1000,missionLimitMicrousd:1000},homologated:true};
function executor(pool:AuthPool){
  return new ChatExecutor(pool,journal,cfg,permit=>({
    getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
    estimateMaxCost:async()=>({currency:"USD",maximumMicros:100}),
    normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
    generateStep:async input=>{
      if(!await permit({operationId:input.operationId,maxCostMicrousd:100,pricingVersion:price.version}))throw Error("denied");
      calls++;
      return parseBrainStepResult(input.operationId,{operationId:input.operationId,status:"COMPLETE",
        proposals:[{kind:"RESPONSE",text:"[Fixture] Answer",complete:true}],contentSegments:[{text:"[Fixture] Answer"}],
        toolCalls:[],finishReason:"STOP",usage:{input:10,output:5},startedAt:new Date().toISOString()});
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
});
