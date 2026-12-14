import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {makeChatHistory} from "../../src/server/chat/history.js";
import {readChatSegments} from "../../src/server/chat/segments.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {parseBrainStepResult,type BrainAdapter} from "../../src/server/models/brain-adapter.js";
import {ChatExecutor} from "../../src/server/queue/chat-executor.js";
import {ChatOutbox} from "../../src/server/queue/outbox.js";

import {manageRoutine} from "../../src/server/routines/manage.js";
import {setRoutineEnabled} from "../../src/server/routines/claim-due.js";
import {historyOperation,historyObjective,historyCriterion} from "../../src/shared/history-contract.js";

import {readHistoryResults} from "../../src/server/routines/vigia.js";
import {runLocalTick} from "../../src/server/routines/tick.js";


import {PostgresSessionStore} from "../../src/server/auth/postgres.js";
import {createSession,parseSessionCookie,validateSession,issueCsrfToken,verifyCsrfToken} from "../../src/server/auth/session.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const connectionString="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==connectionString)throw Error("DISPOSABLE_DB_REQUIRED");
const {Pool}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>AuthPool&{end():Promise<void>}};

const price={version:"golden-local-fixture-v1",inputPerMillionMicros:1000000,outputPerMillionMicros:2000000};


// Provider identity and model are synthetic. Session, queue, ledger and routine use PostgreSQL.
describe.runIf(enabled)("local return journey",()=>{
  it("recovers chat and one scheduled receipt after all client connections close",async()=>{
    const owner=randomUUID(),secret=randomUUID(),writer=new Pool({connectionString});
    const entry={prompt:"Verifique minha rotina.",answer:"Mensagem recebida.",usage:{input:10,output:5}};
    const url="https://fixture.invalid/api/v1/chat/messages";
    const authenticate=(db:AuthPool)=>async(req:Request)=>{
      const result=await validateSession(new PostgresSessionStore(db),parseSessionCookie(req.headers.get("cookie")),Date.now());
      if(!result.ok)return null;
      return {userId:result.session.userId,csrfValid:verifyCsrfToken(secret,result.session.id,req.headers.get("x-csrf-token"))};
    };
    let cookie:string,id:string,taskId:string,messageId:string;
    try{
      await writer.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Offline','ACTIVE')",[owner,owner]);
      await writer.query("INSERT INTO system_controls(user_id,dispatch_enabled,changed_by) VALUES($1,true,'fixture')",[owner]);
      const {rows:[clock]}=await writer.query<{now:Date}>("SELECT clock_timestamp() AS now");
      const startAt=new Date(clock!.now.getTime()+2000).toISOString();
      const draft=await manageRoutine(writer,owner,null,"create",{clientRequestId:randomUUID(),name:"Offline count",confirmScope:true,
        spec:{operation:historyOperation,objective:historyObjective,acceptanceCriteria:[historyCriterion],scope:{read:true},
          latePolicy:"SKIP",maxLatenessSeconds:300,schedule:{schemaVersion:1,kind:"ONCE",timezone:"UTC",startAt}}});
      if(!draft)throw Error("DRAFT_MISSING");
      id=draft.id;
      await manageRoutine(writer,owner,id,"approve",{clientRequestId:randomUUID(),confirmScope:true,expectedVersion:1,
        expiresAt:new Date(clock!.now.getTime()+3600000).toISOString(),revisionId:draft.revisionId,specHash:draft.specHash});
      expect(await setRoutineEnabled(writer,owner,id,2,true)).toMatchObject({enabled:true});

      const login=await createSession(new PostgresSessionStore(writer),{userId:owner,now:Date.now(),secureSecret:secret});
      cookie=login.cookie.split(";")[0]!;
      const admit=makeChatAdmission({pool:writer,authenticate:authenticate(writer)});
      const accepted=await admit(new Request(url,{method:"POST",headers:{cookie,"content-type":"application/json",
        "x-csrf-token":issueCsrfToken(secret,login.session.id)},body:JSON.stringify({clientMessageId:randomUUID(),text:entry.prompt})}));
      expect(accepted.status).toBe(202);
      ({taskId,messageId}=await accepted.json() as {taskId:string;messageId:string});
      expect((await writer.query("SELECT id FROM routines WHERE id=$1 AND next_due_at>clock_timestamp()",[id])).rows).toHaveLength(1);
    }finally{await writer.end();}

    const pool=new Pool({connectionString}),userId=owner;
    try{
      let effects=0,attemptId:string|undefined;
      const data=new Map<string,string>();
      const journal=new BlobJournal({get:async key=>data.get(key)??null,
        set:async(key,value)=>{if(data.has(key))return {modified:false};data.set(key,value);return {modified:true};},
        list:async()=>({blobs:[...data.keys()].map(key=>({key}))})});
      const limit=1000;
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
          const complete=true;
          return parseBrainStepResult(input.operationId,{operationId:input.operationId,status:"COMPLETE",
            proposals:[{kind:"RESPONSE",text:entry.answer,complete}],contentSegments:[{text:entry.answer}],toolCalls:[],
            finishReason:"STOP",usage:entry.usage,startedAt:"2026-12-12T00:00:00.000Z"});
        },
      } satisfies BrainAdapter));
      const wake=await new ChatOutbox(pool,"test").claim(userId);
      expect(wake?.wake.taskId).toBe(taskId);
      expect(await runner.consume(wake!.wake)).toBe("COMPLETED");
      expect(await runner.consume(wake!.wake)).toBe("STALE");
  
      expect(effects).toBe(1);
      expect((await journal.getReceipt(attemptId!,1))?.metadata.actualMicrousd).toBe(20);
      await pool.query("SELECT pg_sleep(GREATEST(0,extract(epoch FROM next_due_at-clock_timestamp()))) FROM routines WHERE id=$1",[id]);
      const flags={routines:true,missions:false};
      expect((await runLocalTick(pool,owner,flags)).queued).toBe(1);
      expect((await runLocalTick(pool,owner,flags)).queued).toBe(0);
    }finally{await pool.end();}

    const reader=new Pool({connectionString});
    try{
      const history=makeChatHistory({db:reader,authenticate:authenticate(reader),cursorKey:Buffer.alloc(32,7)});
      expect((await history(new Request(url))).status).toBe(401);
      const req=new Request(url,{headers:{cookie}});
      const identity=await authenticate(reader)(req);
      expect(identity?.userId).toBe(owner);
      const page=await (await history(req)).json() as {messages:{id:string;generationId:string}[]};
      expect(page.messages).toMatchObject([{id:messageId,contentText:entry.prompt,taskStatus:"COMPLETED"},
        {replyToId:messageId,contentDeferred:true}]);
      const answer=page.messages[1]!;
      expect(await readChatSegments(reader,{userId:identity!.userId,messageId:answer.id,generationId:answer.generationId,after:0,limit:4}))
        .toMatchObject({kind:"PAGE",segments:[{text:entry.answer}]});
      expect(await readHistoryResults(reader,identity!.userId,id)).toMatchObject([{count:"0"}]);
      expect((await reader.query("SELECT amount_microusd::text AS cost FROM cost_ledger WHERE user_id=$1",[owner])).rows)
        .toEqual([{cost:"20"}]);
    }finally{await reader.end();}
  },20000);
});
