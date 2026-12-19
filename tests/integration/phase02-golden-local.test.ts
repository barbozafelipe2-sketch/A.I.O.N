import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {makeChatHistory} from "../../src/server/chat/history.js";
import {readChatSegments} from "../../src/server/chat/segments.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {parseBrainStepResult,type BrainAdapter} from "../../src/server/models/brain-adapter.js";
import {ChatExecutor} from "../../src/server/queue/chat-executor.js";
import {ChatOutbox} from "../../src/server/queue/outbox.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1",url=process.env.DATABASE_URL;
if(enabled&&url!=="postgres://postgres:ci-password@localhost:5432/aion_ci"&&
  (!url||!/^postgres:\/\/postgres:[a-f0-9]{48}@127\.0\.0\.1:\d{4,5}\/aion_mission_smoke$/.test(url)))throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>Pool};
const fixtures=[
  {name:"Portuguese accents and symbol",prompt:"Organize a revisão de amanhã. 🦉",answer:"Revisão de amanhã.",usage:{input:10,output:5},outcome:"COMPLETED",cost:20},
  {name:"Unicode result, unequal token prices",prompt:"Show one label: 出発.",answer:"Label: 出発.",usage:{input:7,output:3},outcome:"COMPLETED",cost:13},
  {name:"Truncation with continuation off",prompt:"Synthetic long response",answer:"Only a committed fragment",usage:{input:9,output:4},outcome:"PARTIAL",cost:17},
  {name:"Budget denial before synthetic effect",prompt:"Budget check only",answer:"Not dispatched",usage:{input:1,output:1},outcome:"WAITING_BUDGET",cost:0},
] as const;
const price={version:"golden-local-fixture-v1",inputPerMillionMicros:1000000,outputPerMillionMicros:2000000};

describe.runIf(enabled)("Phase 02 local golden set: transport and accounting, not model quality",()=>{
  let pool:Pool;
  beforeAll(()=>{pool=new Pg({connectionString:url!});});
  afterAll(async()=>{if(pool)await pool.end();});
  it.each(fixtures)("$name",async entry=>{
    const userId=randomUUID(),otherId=randomUUID();
    for(const user of [userId,otherId])
      await pool.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Synthetic golden owner','ACTIVE')",[user,user]);
    await pool.query("INSERT INTO system_controls(user_id,dispatch_enabled,control_epoch,changed_by) VALUES($1,true,1,'fixture')",[userId]);
    const admit=makeChatAdmission({pool,plainChatLane:true,nativeAccountChat:true,authenticate:async()=>({userId,csrfValid:true})});
    const requestId=randomUUID();
    const request=()=>new Request("https://fixture.invalid/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({clientMessageId:requestId,text:entry.prompt})});
    const accepted=await admit(request());
    expect(accepted.status).toBe(202);
    const {taskId,messageId}=await accepted.json() as {taskId:string;messageId:string};
    expect(await (await admit(request())).json()).toMatchObject({taskId,messageId});
    let effects=0,attemptId:string|undefined;
    const data=new Map<string,string>();
    const journal=new BlobJournal({get:async key=>data.get(key)??null,
      set:async(key,value)=>{if(data.has(key))return {modified:false};data.set(key,value);return {modified:true};},
      list:async()=>({blobs:[...data.keys()].map(key=>({key}))})});
    const limit=entry.outcome==="WAITING_BUDGET"?1:1000;
    const runner=new ChatExecutor(pool,journal,{environment:"test",ownerId:userId,slotVersion:"golden-local-fixture",
      outputBudget:100,timeoutMs:1000,price,homologated:true,limits:{dailyLimitMicrousd:limit,monthlyLimitMicrousd:limit,missionLimitMicrousd:limit}},permit=>({
      getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
      estimateMaxCost:async()=>({currency:"USD",maximumMicros:100}),
      normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
      generateStep:async input=>{
        expect(input.tools).toEqual([]);
        expect(input.inputMessages.at(-1)?.text).toBe(entry.prompt);
        if(!await permit({operationId:input.operationId,maxCostMicrousd:100,pricingVersion:price.version}))throw Error("FIXTURE_PERMIT_DENIED");
        effects++;attemptId=input.operationId;
        const complete=entry.outcome==="COMPLETED";
        return parseBrainStepResult(input.operationId,{operationId:input.operationId,status:complete?"COMPLETE":"PARTIAL",
          proposals:[{kind:"RESPONSE",text:entry.answer,complete}],contentSegments:[{text:entry.answer}],toolCalls:[],
          finishReason:complete?"STOP":"LENGTH",usage:entry.usage,startedAt:"2026-12-12T00:00:00.000Z"});
      },
    } satisfies BrainAdapter));
    const wake=await new ChatOutbox(pool,"test").claim(userId);
    expect(wake?.wake.taskId).toBe(taskId);
    expect(await runner.consume(wake!.wake)).toBe(entry.outcome);
    expect(await runner.consume(wake!.wake)).toBe("STALE");
    const {rows:[task]}=await pool.query<{status:string;result_ref:string|null}>("SELECT status,result_ref FROM tasks WHERE user_id=$1 AND id=$2",[userId,taskId]);
    expect(task?.status).toBe(entry.outcome);
    const {rows:[ledger]}=await pool.query<{events:number;amount:string}>("SELECT count(*)::int AS events,COALESCE(sum(amount_microusd),0)::text AS amount FROM cost_ledger WHERE user_id=$1",[userId]);
    const history=makeChatHistory({db:pool,cursorKey:Buffer.alloc(32,7),authenticate:async()=>({userId:otherId})});
    expect(await (await history(new Request("https://fixture.invalid/api/v1/chat/messages"))).json()).toMatchObject({messages:[]});
    if(entry.outcome==="WAITING_BUDGET"){
      expect(effects).toBe(0);expect(attemptId).toBeUndefined();
      expect(task?.result_ref).toBeNull();expect(ledger).toMatchObject({events:0,amount:"0"});
      return;
    }
    expect(effects).toBe(1);expect(ledger).toMatchObject({events:1,amount:String(entry.cost)});
    expect((await journal.getReceipt(attemptId!,1))?.metadata).toMatchObject({actualMicrousd:entry.cost,pricingVersion:price.version,accuracy:"ESTIMATED"});
    const {rows:[message]}=await pool.query<{generation_id:string}>("SELECT generation_id FROM messages WHERE user_id=$1 AND id=$2 AND reply_to_id=$3",[userId,task!.result_ref,messageId]);
    const scope={userId,messageId:task!.result_ref!,generationId:message!.generation_id,after:0,limit:4};
    expect(await readChatSegments(pool,scope)).toMatchObject({kind:"PAGE",segments:[{text:entry.answer}]});
    expect(await readChatSegments(pool,{...scope,userId:otherId})).toEqual({kind:"NOT_FOUND"});
  });
});
