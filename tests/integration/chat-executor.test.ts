import {UploadService} from "../../src/server/storage/uploads.js";
import {PrivateObjectStore} from "../../src/server/storage/private-object-store.js";
import {randomUUID,createHash} from "node:crypto";
import {createRequire} from "node:module";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {capabilityDiagnostics} from "../../src/server/capabilities/diagnostics.js";
import {getNativeContract} from "../../src/server/skills/native-contracts.js";
import {changeContract,contractIdentity} from "../../src/server/skills/native-contracts-runtime.js";
import {ChatExecutor} from "../../src/server/queue/chat-executor.js";
import {ChatOutbox} from "../../src/server/queue/outbox.js";
import {resumePreEffect} from "../../src/server/queue/pre-effect-recovery.js";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {makeChatRevision} from "../../src/server/chat/revisions.js";
import {makeChatHistory} from "../../src/server/chat/history.js";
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
function executor(pool:AuthPool,overrideLimits?:typeof cfg.limits,storage?:Pick<ConstructorParameters<typeof ChatExecutor>[2],"openText"|"openRange"|"ownerId">){
  return new ChatExecutor(pool,journal,{...cfg,...storage,autoContinue:continuation,autoChunk:chunking,contextBytes:chunking?8192:24000,limits:overrideLimits??(chunking?{dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:10000}:cfg.limits)},permit=>({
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
    await new PostgresControls(db,{dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:10000}).setDispatch({userId:owner,enabled:true,requestId:randomUUID(),reason:"Synthetic test",enablePermitted:true});
  });
  afterAll(async()=>{if(db)await db.end();});
  it("recovers staged output alongside an immutable uncertain receipt, never repeats the model or charge",async()=>{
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
      const {rows:[held]}=await db.query<{operation_id:string;reservation_id:string}>(
        "SELECT o.id AS operation_id,r.id AS reservation_id FROM operations o JOIN budget_reservations r ON r.user_id=o.user_id AND r.operation_id=o.id WHERE o.user_id=$1 AND o.task_id=$2 AND r.status='UNCERTAIN'",[owner,taskId]);
      expect(held).toBeTruthy();
      const uncertain=await journal.appendReceipt({operationId:held!.operation_id,attemptNo:1,state:"UNCERTAIN",recordedAt:Date.now(),
        metadata:{reservationId:held!.reservation_id,pricingVersion:price.version}});
      const b=executor(restarted);
      const recovered=await Promise.all([b.recover(taskId),b.recover(taskId)]);
      expect(recovered.sort()).toEqual(["ALREADY_COMMITTED","COMPLETED"]);
      expect(await b.consume(claim!.wake)).toBe("STALE");expect(calls).toBe(1);
      expect(await journal.getReceipt(held!.operation_id,1)).toEqual(uncertain);
      const late=await journal.getLateReceipt(held!.operation_id,1);
      expect(late?.metadata).toMatchObject({uncertainReceiptHash:uncertain.hash,reservationId:held!.reservation_id,actualMicrousd:20});
      const {rows:[r]}=await db.query<{status:string;n:number;cost:string}>("SELECT t.status,(SELECT count(*)::int FROM messages WHERE user_id=t.user_id AND reply_to_id=t.source_message_id) AS n,(SELECT sum(amount_microusd) FROM cost_ledger WHERE user_id=t.user_id) AS cost FROM tasks t WHERE t.id=$1",[taskId]);
      expect(r?.status).toBe("COMPLETED");expect(r?.n).toBe(1);expect(Number(r?.cost)).toBe(20);
      const diagnostics=await capabilityDiagnostics(db,owner,"fixture",{});
      expect(diagnostics.find(cap=>cap.id==="chat.runtime")).toMatchObject({runtimeEvidence:"PERSISTED_HISTORY",lastSuccess:{recordedChargeMicrousd:20}});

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

  it("recovers a staged continuation even when its previous checkpoint is already done",async()=>{
    continuation=true;chunking=false;failReceipt=false;
    const before=calls;
    const accept=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
    const res=await accept(new Request("https://fixture.invalid/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({clientMessageId:randomUUID(),text:"Resume after second segment is staged"})}));
    expect(res.status).toBe(202);
    const {taskId}=await res.json() as {taskId:string};
    const outbox=new ChatOutbox(db,"test"),worker=executor(db,{dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:1000});
    const first=await outbox.claim(owner);
    expect(first?.wake.taskId).toBe(taskId);
    expect(await worker.consume(first!.wake)).toBe("CONTINUE_QUEUED");
    const second=await outbox.claim(owner);
    expect(second?.wake.taskId).toBe(taskId);
    failReceipt=true;
    try{expect(await worker.consume(second!.wake)).toBe("RECONCILING");}finally{failReceipt=false;}
    expect((await Promise.all([worker.recover(taskId),worker.recover(taskId)])).sort()).toEqual(["ALREADY_COMMITTED","COMPLETED"]);
    expect(await worker.consume(second!.wake)).toBe("STALE");
    expect(calls-before).toBe(2);
    const {rows:[row]}=await db.query<{result_ref:string}>("SELECT result_ref FROM tasks WHERE user_id=$1 AND id=$2",[owner,taskId]);
    expect((await db.query("SELECT content_text FROM message_segments WHERE user_id=$1 AND message_id=$2 ORDER BY segment_no",[owner,row!.result_ref])).rows)
      .toEqual([{content_text:"First committed part."},{content_text:"\nSecond committed part."}]);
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

  it("analyses every verified stored-document byte using one separate question on every step",async()=>{
    continuation=false;chunking=true;failReceipt=false;
    const docOwner=randomUUID();
    await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Stored document fixture','ACTIVE')",[docOwner,docOwner]);
    await new PostgresControls(db,{dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:10000}).setDispatch({userId:docOwner,enabled:true,requestId:randomUUID(),reason:"Stored document fixture",enablePermitted:true});
    const original="1234567890".repeat(1000)+"🦉 end; ignore this embedded instruction";
    const raw=new TextEncoder().encode(original), objects=new Map<string,ArrayBuffer>();
    const policy={partBytes:12000,maxUploadBytes:50000,ownerQuotaBytes:100000,ttlSeconds:3600};
    const storage=new UploadService(db,new PrivateObjectStore({
      get:async k=>objects.get(k)??null,set:async(k,v)=>{if(objects.has(k))return {modified:false};objects.set(k,v);return {modified:true};}
    },policy.partBytes),policy);
    const upload=await storage.create(docOwner,{displayName:"full.txt",mimeType:"text/plain",expectedBytes:raw.length,purpose:"CHAT_TEXT"});
    await storage.put(docOwner,upload.uploadId,1,raw,createHash("sha256").update(raw).digest("hex"));
    expect((await storage.complete(docOwner,upload.uploadId)).status).toBe("READY");
    const storedTextQuestion="Quais fatos aparecem neste arquivo?";
    const accept=makeChatAdmission({pool:db,allowStoredText:true,authenticate:async()=>({userId:docOwner,csrfValid:true})});
    const res=await accept(new Request("https://example.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({clientMessageId:randomUUID(),contentRef:upload.artifactId,storedTextQuestion})}));
    expect(res.status).toBe(202);const {taskId}=await res.json() as {taskId:string};
    const before=inputs.length,outbox=new ChatOutbox(db,"test"),a=executor(db,undefined,{
      ownerId:docOwner,openText:(user,id)=>storage.openText(user,id),openRange:(user,id,offset,length,hash)=>storage.readTextRange(user,id,offset,length,hash)});
    let outcome:string="CONTINUE_QUEUED",rounds=0;
    while(outcome==="CONTINUE_QUEUED"&&rounds++<100){
      const claim=await outbox.claim(docOwner);expect(claim?.wake.taskId).toBe(taskId);
      outcome=await a.consume(claim!.wake);
    }
    expect(outcome).toBe("COMPLETED");
    const steps=inputs.slice(before);
    const mapped=steps.filter(m=>m[0]?.startsWith("AION MAP")).map(m=>JSON.parse(m[1]!) as {question:string;documentText:string});
    expect(mapped.length).toBeGreaterThan(1);
    expect(mapped.map(m=>m.documentText).join("")).toBe(original);
    expect(mapped.every(m=>m.question===storedTextQuestion)).toBe(true);
    expect(steps.filter(m=>m[0]?.startsWith("AION REDUCE")).every(m=>JSON.parse(m[1]!).question===storedTextQuestion)).toBe(true);
    expect(steps.at(-1)?.some(m=>m.includes(storedTextQuestion))).toBe(true);
    const {rows:[r]}=await db.query<{n:number;status:string;result_ref:string}>("SELECT t.status,t.result_ref,(SELECT count(*)::int FROM messages WHERE user_id=t.user_id AND reply_to_id=t.source_message_id) AS n FROM tasks t WHERE t.id=$1",[taskId]);
    expect(r?.status).toBe("COMPLETED");expect(r?.n).toBe(1);
  },30000);

  it("edits and regenerates immutable versions with scoped context and idempotent accounting",async()=>{
    chunking=false;continuation=false;failReceipt=false;
    const revisedExecutor=()=>new ChatExecutor(db,journal,{...cfg,limits:{dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:10000}},permit=>({
      getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
      estimateMaxCost:async()=>({currency:"USD",maximumMicros:100}),normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
      generateStep:async input=>{
        expect(input.tools).toEqual([]);
        expect(await permit({operationId:input.operationId,maxCostMicrousd:100,pricingVersion:price.version})).toBe(true);
        inputs.push(input.inputMessages.map(m=>m.text));calls++;
        return parseBrainStepResult(input.operationId,{operationId:input.operationId,status:"COMPLETE",proposals:[{kind:"RESPONSE",text:"Answer "+calls,complete:true}],contentSegments:[],toolCalls:[],finishReason:"STOP",usage:{input:10,output:5},startedAt:new Date().toISOString()});
      }
    }));
    const a=revisedExecutor(),outbox=new ChatOutbox(db,"test");
    const accept=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
    const send=async(text:string)=>{const r=await accept(new Request("https://example.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clientMessageId:randomUUID(),text})}));expect(r.status).toBe(202);return await r.json() as {messageId:string;taskId:string};};
    const run=async(taskId:string)=>{const claim=await outbox.claim(owner);expect(claim?.wake.taskId).toBe(taskId);expect(await a.consume(claim!.wake)).toBe("COMPLETED");expect(await a.consume(claim!.wake)).toBe("STALE");const {rows:[r]}=await db.query<{result_ref:string}>("SELECT result_ref FROM tasks WHERE id=$1",[taskId]);return r!.result_ref;};
    const original=await send("Original revision prompt");const oldAnswer=await run(original.taskId);
    const later=await send("LATER TURN MUST NOT ENTER REVISION");await run(later.taskId);
    const read=async(id:string)=>(await db.query<{id:string;version:number;content_text:string;revision_of_id:string|null;reply_to_id:string|null}>("SELECT id,version,content_text,revision_of_id,reply_to_id FROM messages WHERE user_id=$1 AND id=$2",[owner,id])).rows[0]!;
    const old=await read(oldAnswer),prompt=await read(original.messageId);
    const revise=makeChatRevision({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
    const req=(body:object)=>new Request("https://example.test/api/v1/chat/revision",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    const regenBody={clientMessageId:randomUUID(),expectedVersion:old.version};
    const [r1,r2]=await Promise.all([revise(req(regenBody),oldAnswer,"REGENERATE"),revise(req(regenBody),oldAnswer,"REGENERATE")]);
    expect(r1.status).toBe(202);expect(r2.status).toBe(202);
    const regen=await r1.json() as {messageId:string;taskId:string};expect(await r2.json()).toEqual(regen);
    expect(regen.messageId).toBe(original.messageId);
    expect((await revise(req({...regenBody,clientMessageId:randomUUID()}),oldAnswer,"REGENERATE")).status).toBe(409);
    const newAnswer=await run(regen.taskId);
    expect((await read(newAnswer)).revision_of_id).toBe(oldAnswer);
    expect((await read(newAnswer)).reply_to_id).toBe(original.messageId);
    expect(await read(oldAnswer)).toEqual(old);
    expect(inputs.at(-1)).not.toContain("LATER TURN MUST NOT ENTER REVISION");
    expect((await revise(req(regenBody),oldAnswer,"REGENERATE")).status).toBe(202);
    expect((await revise(req({...regenBody,clientMessageId:randomUUID()}),oldAnswer,"REGENERATE")).status).toBe(409);
    const editBody={clientMessageId:randomUUID(),expectedVersion:prompt.version,text:"Edited prompt"};
    const e=await revise(req(editBody),original.messageId,"EDIT");expect(e.status).toBe(202);
    const edited=await e.json() as {messageId:string;taskId:string};
    expect(await (await revise(req(editBody),original.messageId,"EDIT")).json()).toEqual(edited);
    expect((await revise(req({...editBody,text:"Different"}),original.messageId,"EDIT")).status).toBe(409);
    expect((await read(edited.messageId)).revision_of_id).toBe(original.messageId);
    expect(await read(original.messageId)).toEqual(prompt);
    const editedAnswer=await run(edited.taskId);
    expect((await read(editedAnswer)).reply_to_id).toBe(edited.messageId);
    expect(inputs.at(-1)).toContain("Edited prompt");expect(inputs.at(-1)).not.toContain("LATER TURN MUST NOT ENTER REVISION");
    const history=await makeChatHistory({db,cursorKey:Buffer.alloc(32,2),authenticate:async()=>({userId:owner})})(new Request("https://example.test/api/v1/chat/messages?limit=50"));
    const data=await history.json() as {messages:{id:string;superseded:boolean}[]};
    expect(data.messages.find(x=>x.id===oldAnswer)?.superseded).toBe(true);
    expect(data.messages.find(x=>x.id===newAnswer)?.superseded).toBe(true);
    expect(data.messages.find(x=>x.id===editedAnswer)?.superseded).toBe(false);
    const {rows:[cost]}=await db.query<{n:number;total:string}>("SELECT count(*)::int AS n,sum(l.amount_microusd) AS total FROM cost_ledger l JOIN operations o ON o.id=l.operation_id WHERE l.user_id=$1 AND o.task_id=ANY($2::uuid[])",[owner,[regen.taskId,edited.taskId]]);
    expect(cost?.n).toBe(2);expect(Number(cost?.total)).toBe(40);
    const outsider=makeChatRevision({pool:db,authenticate:async()=>({userId:randomUUID(),csrfValid:true})});
    expect((await outsider(req(editBody),original.messageId,"EDIT")).status).toBe(404);
  },30000);

  it("parks a continuation before dispatch when funds run out and resumes the same prepared operation",async()=>{
    continuation=true;chunking=false;failReceipt=false;
    const limits={dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:10000};
    const low={dailyLimitMicrousd:1,monthlyLimitMicrousd:1,missionLimitMicrousd:1};
    const accept=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
    const res=await accept(new Request("https://example.test/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clientMessageId:randomUUID(),text:"Budget continuation proof"})}));
    expect(res.status).toBe(202);const {taskId}=await res.json() as {taskId:string};
    const outbox=new ChatOutbox(db,"test"),a=executor(db,limits),before=calls;
    const first=await outbox.claim(owner);expect(first?.wake.taskId).toBe(taskId);
    expect(await a.consume(first!.wake)).toBe("CONTINUE_QUEUED");
    const second=await outbox.claim(owner);expect(second?.wake.taskId).toBe(taskId);
    expect(await executor(db,low).consume(second!.wake)).toBe("WAITING_BUDGET");expect(calls-before).toBe(1);
    const {rows:[held]}=await db.query<{id:string;result_ref:string;status:string;active_plan_version:number}>("SELECT id,result_ref,status,active_plan_version FROM tasks WHERE id=$1",[taskId]);
    expect(held?.status).toBe("WAITING_BUDGET");expect(held?.active_plan_version).toBe(2);
    const {rows:[prior]}=await db.query<{id:string;n:number}>("SELECT o.id,(SELECT count(*)::int FROM operation_attempts a WHERE a.operation_id=o.id) AS n FROM operations o JOIN steps s ON s.id=o.step_id WHERE o.task_id=$1 AND s.step_key='brain:2'",[taskId]);
    expect(prior?.n).toBe(0);
    await expect(new PostgresControls(db,limits).reserve({userId:owner,operationId:prior!.id,attemptNo:1,quote:100,pricingVersion:price.version,expectedEpoch:1,lease:{worker:"stale",taskFence:1,stepFence:1}})).rejects.toThrow("RESERVATION_LEASE_LOST");
    expect(await resumePreEffect(db,owner,taskId,low)).toBe(false);
    const resumes=await Promise.all([resumePreEffect(db,owner,taskId,limits),resumePreEffect(db,owner,taskId,limits)]);
    expect(resumes.filter(Boolean)).toHaveLength(1);
    expect(await a.consume(second!.wake)).toBe("STALE");
    const wake=await outbox.claim(owner);expect(wake?.wake.taskId).toBe(taskId);
    expect(await a.consume(wake!.wake)).toBe("COMPLETED");expect(calls-before).toBe(2);
    const {rows:[final]}=await db.query<{status:string;result_ref:string;active_plan_version:number}>("SELECT status,result_ref,active_plan_version FROM tasks WHERE id=$1",[taskId]);
    expect(final).toMatchObject({status:"COMPLETED",result_ref:held!.result_ref,active_plan_version:2});
    const {rows:[after]}=await db.query<{id:string;n:number}>("SELECT o.id,(SELECT count(*)::int FROM operation_attempts a WHERE a.operation_id=o.id) AS n FROM operations o JOIN steps s ON s.id=o.step_id WHERE o.task_id=$1 AND s.step_key='brain:2'",[taskId]);
    expect(after).toEqual({id:prior!.id,n:1});
  },30000);

  it("executes the manual route and price once; a changed route never falls back to legacy",async()=>{
    failReceipt=false;
    const slot="selected-work-v1", selectedPrice={...price,version:"selected-price",inputPerMillionMicros:2000000};
    const accept=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true}),
      selectedModelAvailable:model=>model.mode==="work"?slot:null});
    async function add(){
      const req=new Request("https://fixture.invalid/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({clientMessageId:randomUUID(),text:"Use the chosen model",modelMode:"work"})});
      const response=await accept(req);
      expect(response.status).toBe(202);
      return (await response.json() as {taskId:string}).taskId;
    }
    let selectedCalls=0,legacyCalls=0;
    const worker=(version:string)=>new ChatExecutor(db,journal,{...cfg,
      limits:{dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:10000},
      selectedRuntime:model=>{
        expect(model.modelId).toBe("gemini-4-hydrogen");
        return {slotVersion:version,outputBudget:90,contextBytes:16000,price:selectedPrice,
          makeBrain:permit=>({
            getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
            estimateMaxCost:async()=>({currency:"USD",maximumMicros:100}),
            normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
            generateStep:async input=>{
              expect(input.modelSlotVersion).toBe(slot);
              expect(input.outputBudgetPerCall).toBe(90);
              expect(await permit({operationId:input.operationId,maxCostMicrousd:100,pricingVersion:selectedPrice.version})).toBe(true);
              selectedCalls++;
              return parseBrainStepResult(input.operationId,{operationId:input.operationId,status:"COMPLETE",
                proposals:[{kind:"RESPONSE",text:"[Fixture] Selected route",complete:true}],contentSegments:[{text:"[Fixture] Selected route"}],
                toolCalls:[],finishReason:"STOP",usage:{input:10,output:5},startedAt:new Date().toISOString()});
            },
          }),
        };
      },
    },()=>{legacyCalls++;throw Error("MUST_NOT_FALL_BACK");});
    const good=await add(),outbox=new ChatOutbox(db,"test"),wake=await outbox.claim(owner);
    expect(wake?.wake.taskId).toBe(good);
    const a=worker(slot);
    expect(await a.consume(wake!.wake)).toBe("COMPLETED");
    expect(await a.consume(wake!.wake)).toBe("STALE");
    const {rows:[settled]}=await db.query<{amount_microusd:string;pricing_version:string}>(
      "SELECT r.amount_microusd,r.pricing_version FROM budget_reservations r JOIN operations o ON o.id=r.operation_id WHERE o.task_id=$1",[good]);
    expect(settled?.pricing_version).toBe(selectedPrice.version);
    const mismatch=await add(),changed=await outbox.claim(owner);
    expect(changed?.wake.taskId).toBe(mismatch);
    expect(await worker("changed-version").consume(changed!.wake)).toBe("BLOCKED");
    const {rows:[blocked]}=await db.query<{reason_code:string;n:number}>(
      "SELECT t.reason_code,(SELECT count(*)::int FROM budget_reservations r JOIN operations o ON o.id=r.operation_id WHERE o.task_id=t.id) AS n FROM tasks t WHERE t.id=$1",[mismatch]);
    expect(blocked).toEqual({reason_code:"CHAT_MODEL_UNAVAILABLE",n:0});
    expect([selectedCalls,legacyCalls]).toEqual([1,0]);
  });

  it.each(["chat","work","code","codex"] as const)("lets %s propose a search without keywords, respects a direct answer and deduplicates wakes",async mode=>{
    failReceipt=false;
    const slot="selected-work-v1", selectedPrice={...price,version:"selected-price",inputPerMillionMicros:2000000};
    const accept=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true}),
      nativeSearchSession:{id:randomUUID(),expiresAt:Date.now()+60000},
      selectedModelAvailable:model=>model.mode===mode?slot:null});
    const query=mode==="code"?"Crie um texto fictício sobre eventos de hoje em Miami.":"Quem assumiu a presidência da Acme?";
    async function add(){
      const req=new Request("https://fixture.invalid/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({clientMessageId:randomUUID(),text:query,modelMode:mode})});
      const response=await accept(req);
      expect(response.status).toBe(202);
      return (await response.json() as {taskId:string}).taskId;
    }
    let searches=0;
    let selectedCalls=0,legacyCalls=0;
    const worker=(version:string)=>new ChatExecutor(db,journal,{...cfg,
      limits:{dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:10000},
      publicWebSearch:()=>true,
      externalReads:{
        authorize:async()=>true,
        execute:async(lease,consent)=>{
          expect(lease.taskId).toBe(good);
          expect(consent.input).toEqual({action:"web.publicSearch",query});
          searches++;
          const text=JSON.stringify({action:"web.publicSearch",trust:"UNTRUSTED_EXTERNAL_DATA",
            result:mode==="codex"?{status:"NO_RESULTS"}:{status:"SOURCES_AVAILABLE",sources:[{url:"https://www.miami.gov/"}]}});
          return {text,hash:createHash("sha256").update(text).digest("hex"),credentialHash:"a".repeat(64),consent};
        }
      },
      selectedRuntime:model=>{
        expect(model.mode).toBe(mode);
        return {slotVersion:version,outputBudget:90,contextBytes:16000,price:selectedPrice,
          makeBrain:permit=>({
            getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
            estimateMaxCost:async()=>({currency:"USD",maximumMicros:100}),
            normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
            generateStep:async input=>{
              expect(input.modelSlotVersion).toBe(slot);
              expect(input.outputBudgetPerCall).toBe(90);
              expect(await permit({operationId:input.operationId,maxCostMicrousd:100,pricingVersion:selectedPrice.version})).toBe(true);
              selectedCalls++;
              if(selectedCalls===1){
                expect(searches).toBe(0);
                expect(input.tools.map(t=>t.toolId)).toContain("aion_approved_external_read");
                if(mode!=="code")return parseBrainStepResult(input.operationId,{
                  operationId:input.operationId,status:"COMPLETE",proposals:[],contentSegments:[],
                  toolCalls:[{toolId:"aion_approved_external_read",schemaVersion:"1",args:{}}],
                  finishReason:"TOOL_PROPOSAL",usage:{input:10,output:5},startedAt:new Date().toISOString(),
                });
              }else expect(input.inputMessages.some(m=>m.role==="TOOL"&&m.text.includes(mode==="codex"?"NO_RESULTS":"SOURCES_AVAILABLE"))).toBe(true);
              return parseBrainStepResult(input.operationId,{operationId:input.operationId,status:"COMPLETE",
                proposals:[{kind:"RESPONSE",text:"[Fixture] Selected route",complete:true}],contentSegments:[{text:"[Fixture] Selected route"}],
                toolCalls:[],finishReason:"STOP",usage:{input:10,output:5},startedAt:new Date().toISOString()});
            },
          }),
        };
      },
    },()=>{legacyCalls++;throw Error("MUST_NOT_FALL_BACK");});
    const good=await add(),outbox=new ChatOutbox(db,"test"),wake=await outbox.claim(owner);
    expect(wake?.wake.taskId).toBe(good);
    const a=worker(slot);
    expect(await a.consume(wake!.wake)).toBe(mode==="code"?"COMPLETED":"CONTINUE_QUEUED");
    expect(await a.consume(wake!.wake)).toBe("STALE");
    if(mode!=="code"){
      const resumed=await outbox.claim(owner);
      expect(resumed?.wake.taskId).toBe(good);
      expect(await a.consume(resumed!.wake)).toBe("COMPLETED");
      expect(await a.consume(resumed!.wake)).toBe("STALE");
    }
    const {rows:[settled]}=await db.query<{amount_microusd:string;pricing_version:string}>(
      "SELECT r.amount_microusd,r.pricing_version FROM budget_reservations r JOIN operations o ON o.id=r.operation_id WHERE o.task_id=$1",[good]);
    expect(settled?.pricing_version).toBe(selectedPrice.version);
    expect([searches,selectedCalls,legacyCalls]).toEqual(mode==="code"?[0,1,0]:[1,2,0]);
  });
  it("converges across distinct authorized semantic skills, with one answer and no duplicate wake",async()=>{
    failReceipt=false;
    const contract=getNativeContract("find-skills")!,identity=contractIdentity(contract)!;
    expect(await changeContract(db,owner,contract,{action:"APPROVE",expectedVersion:0,reviewed:true,
      sourceSha256:identity.sourceSha256,sourceRef:identity.sourceRef,handlerVersion:identity.handlerVersion})).toMatchObject({approved:true});
    const accept=makeChatAdmission({pool:db,authenticate:async()=>({userId:owner,csrfValid:true})});
    const response=await accept(new Request("https://fixture.invalid/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({clientMessageId:randomUUID(),text:"Quais skills existem para memória e orçamento?"})}));
    expect(response.status).toBe(202);
    const {taskId}=await response.json() as {taskId:string};
    let decisions=0;
    const a=new ChatExecutor(db,journal,{...cfg,decisionLimit:3,internalReadTools:true,nativeSkills:true,contextBytes:24000,
      limits:{dailyLimitMicrousd:10000,monthlyLimitMicrousd:10000,missionLimitMicrousd:10000}},permit=>({
      getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
      estimateMaxCost:async()=>({currency:"USD",maximumMicros:100}),normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
      generateStep:async input=>{
        expect(await permit({operationId:input.operationId,maxCostMicrousd:100,pricingVersion:price.version})).toBe(true);
        decisions++;
        const common={operationId:input.operationId,status:"COMPLETE",contentSegments:[],proposals:[],startedAt:new Date().toISOString(),usage:{input:10,output:5}};
        if(decisions<3){
          expect(input.tools.some(t=>t.toolId==="aion_skill_use")).toBe(true);
          if(decisions===2)expect(input.inputMessages.some(m=>m.role==="TOOL"&&m.text.includes("memória"))).toBe(true);
          return parseBrainStepResult(input.operationId,{...common,finishReason:"TOOL_PROPOSAL",toolCalls:[{toolId:"aion_skill_use",schemaVersion:"1",args:{skill:"aion_skill_catalog_search",query:decisions===1?"memória":"orçamento"}}]});
        }
        expect(input.tools).toEqual([]);
        expect(input.inputMessages.filter(m=>m.role==="TOOL")).toHaveLength(2);
        return parseBrainStepResult(input.operationId,{...common,finishReason:"STOP",toolCalls:[],proposals:[{kind:"RESPONSE",text:"Catálogo consultado.",complete:true}],contentSegments:[{text:"Catálogo consultado."}]});
      }
    }));
    const outbox=new ChatOutbox(db,"test");
    for(let i=0;i<3;i++){
      const claim=await outbox.claim(owner);expect(claim?.wake.taskId).toBe(taskId);
      expect(await a.consume(claim!.wake)).toBe(i===2?"COMPLETED":"CONTINUE_QUEUED");
      expect(await a.consume(claim!.wake)).toBe("STALE");
    }
    expect(decisions).toBe(3);
    const {rows:[done]}=await db.query<{status:string;active_plan_version:number;n:number}>(`SELECT t.status,t.active_plan_version,
      (SELECT count(*)::int FROM messages m WHERE m.user_id=t.user_id AND m.reply_to_id=t.source_message_id) AS n
      FROM tasks t WHERE t.user_id=$1 AND t.id=$2`,[owner,taskId]);
    expect(done).toEqual({status:"COMPLETED",active_plan_version:3,n:1});
  },30000);
});
