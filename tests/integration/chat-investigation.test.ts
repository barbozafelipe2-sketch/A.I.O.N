import {createHash,randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it,vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {makeChatAdmission} from "../../src/server/chat/admission.js";
import {ChatExecutor} from "../../src/server/queue/chat-executor.js";
import {ChatOutbox} from "../../src/server/queue/outbox.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import {makeExternalChatRuntime} from "../../src/server/queue/approved-external-read.js";
import {parseBrainStepResult,type BrainAdapter} from "../../src/server/models/brain-adapter.js";
const dbUrl="postgres://postgres:ci-password@localhost:5432/aion_ci",enabled=process.env.AION_AUTH_DB_TEST==="1";
if(enabled&&process.env.DATABASE_URL!==dbUrl)throw Error("DISPOSABLE_DB_REQUIRED");
const {Pool}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>AuthPool&{end():Promise<void>}};
const commit="a".repeat(40),tree="b".repeat(40),repo="fixture-org/aion";
const data=Buffer.from("export const x=1;\n// needle\nexport const y=2;");
const blob={sha:createHash("sha1").update("blob "+data.length+"\0").update(data).digest("hex"),size:data.length,encoding:"base64",content:data.toString("base64")};
describe.runIf(enabled)("AION investigations on its existing durable chat queue",()=>{
  it("completes the selected-model repo audit past six decisions, persists and replays each tool result without repeat fetch or extra messages",async()=>{
    const owner=randomUUID(),session=randomUUID(),pool=new Pool({connectionString:dbUrl});
    const paths=["src/a.ts","src/b.ts"],reads:string[]=[];
    const entries=paths.map(path=>({path,type:"blob",mode:"100644",sha:blob.sha,size:blob.size}));
    vi.stubGlobal("fetch",vi.fn(async(url:URL,init?:RequestInit)=>{
      expect(url.origin).toBe("https://api.github.com");
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      expect(init?.redirect).toBe("error");
      const root="/repos/"+repo,path=url.pathname;reads.push(path);
      if(path===root)return Response.json({full_name:repo,default_branch:"main",private:false});
      if(path===root+"/commits/main"||path===root+"/commits/"+commit)return Response.json({sha:commit,commit:{tree:{sha:tree}}});
      if(path===root+"/git/trees/"+tree)return Response.json({tree:entries,truncated:false});
      if(path===root+"/git/blobs/"+blob.sha)return Response.json(blob);
      if(path.startsWith(root+"/contents/"))return Response.json({...blob,type:"file",path:path.slice((root+"/contents/").length)});
      throw Error("UNEXPECTED_NETWORK");
    }));
    try{
      await pool.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Investigation fixture','ACTIVE')",[owner,owner]);
      await pool.query("INSERT INTO sessions(id,user_id,token_hash,expires_at,last_seen_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour',clock_timestamp())",[session,owner,createHash("sha256").update(session).digest("hex")]);
      const limits={dailyLimitMicrousd:20000,monthlyLimitMicrousd:20000,missionLimitMicrousd:20000};
      await new PostgresControls(pool,limits).setDispatch({userId:owner,enabled:true,requestId:randomUUID(),reason:"synthetic investigation",enablePermitted:true});
      const slot="selected-investigation-model",price={version:"investigation-fixture",inputPerMillionMicros:1000000,outputPerMillionMicros:2000000};
      const config={environment:"test" as const,ownerId:owner,slotVersion:"legacy-do-not-use",outputBudget:100,timeoutMs:1000,price,limits,homologated:true,
        investigationTools:true,internalReadTools:true,nativeSkills:true,contextBytes:60000,
        externalReads:makeExternalChatRuntime(pool,{ownerSub:owner,origin:"https://fixture.invalid",secret:"synthetic-investigation-fixture",env:{APP_ENV:"production",AION_CHAT_PUBLIC_GITHUB_ENABLED:"1"},nativeSourcesOnly:true})};
      const accept=makeChatAdmission({pool,authenticate:async()=>({userId:owner,csrfValid:true}),
        externalReadSession:{id:session,expiresAt:Date.now()+600000,nativeSourcesOnly:true,allowGitHub:true},selectedModelAvailable:()=>slot,plainChatLane:true,nativeAccountChat:true});
      const response=await accept(new Request("https://fixture.invalid/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
        clientMessageId:randomUUID(),text:"Audite todo o repositório https://github.com/"+repo,modelMode:"work",
        externalRead:{input:{action:"github.repositorySnapshot",repo},allowModelAccess:true,dispatchMode:"ON_REQUEST"},
      })}));
      expect(response.status).toBe(202);const {taskId}=await response.json() as {taskId:string};
      const {rows:[admitted]}=await pool.query<{value:unknown}>("SELECT acceptance->'externalRead' AS value FROM tasks WHERE user_id=$1 AND id=$2",[owner,taskId]);
      expect(admitted?.value).toMatchObject({input:{action:"github.repositorySnapshot",repo},dispatchMode:"ON_REQUEST"});
      const blobs=new Map<string,string>(),journal=new BlobJournal({get:async k=>blobs.get(k)??null,set:async(k,v)=>{
        if(blobs.has(k))return {modified:false};blobs.set(k,v);return {modified:true};
      },list:async()=>({blobs:[...blobs.keys()].map(key=>({key}))})});
      const plan:{toolId:string;args:Record<string,unknown>}[]=[
        {toolId:"aion_approved_external_read",args:{}},
        {toolId:"aion_investigate_repository",args:{action:"info"}},
        {toolId:"aion_investigate_repository",args:{action:"tree",limit:1}},
        {toolId:"aion_investigate_repository",args:{action:"tree",offset:1,limit:1}},
        {toolId:"aion_investigate_repository",args:{action:"tree",offset:0,limit:1}}, // deliberate duplicate; no provider replay
        {toolId:"aion_investigate_repository",args:{action:"file",path:paths[0]}},
        {toolId:"aion_investigate_repository",args:{action:"files",paths}},
        {toolId:"aion_investigate_repository",args:{action:"grep",query:"needle"}},
        {toolId:"aion_investigate_repository",args:{action:"search",query:"export"}},
        {toolId:"aion_investigation_memory",args:{goal:"Audit",findings:[{title:"Review line",severity:"info",evidence:{path:paths[0],firstLine:2,lastLine:2}}],nextSteps:["Report coverage"]}},
        {toolId:"aion_investigate_skill",args:{action:"list",query:"auditoria"}},
        {toolId:"aion_investigate_skill",args:{action:"load",skillId:"auditoria-de-entregavel",document:"checklist"}},
      ];
      let calls=0;let fixtureError:unknown;
      const makeWorker=()=>new ChatExecutor(pool,journal,{...config,selectedRuntime:pin=>{
        expect(pin.mode).toBe("work");
        return {slotVersion:slot,outputBudget:100,contextBytes:60000,price,makeBrain:permit=>({
          getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),estimateMaxCost:async()=>({currency:"USD",maximumMicros:100}),
          normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
          generateStep:async input=>{
            try{expect(input.modelSlotVersion).toBe(slot);
            expect(await permit({operationId:input.operationId,maxCostMicrousd:100,pricingVersion:price.version})).toBe(true);
            const choice=plan[calls++];
            const result={operationId:input.operationId,status:"COMPLETE",contentSegments:[],proposals:[],toolCalls:[],usage:{input:10,output:5},startedAt:new Date().toISOString()};
            if(choice){
              expect(input.tools.some(t=>t.toolId===choice.toolId),JSON.stringify(choice)).toBe(true);
              return parseBrainStepResult(input.operationId,{...result,finishReason:"TOOL_PROPOSAL",toolCalls:[{...choice,schemaVersion:"1"}]});
            }
            expect(input.inputMessages.some(m=>m.role==="TOOL"&&m.text.includes("PARTIAL_EVIDENCE_ONLY")&&m.text.includes("completeContentFiles"))).toBe(true);
            return parseBrainStepResult(input.operationId,{...result,finishReason:"STOP",proposals:[{kind:"RESPONSE",text:"Observed audit evidence; coverage remains limited.",complete:true}]});
            }catch(e){fixtureError=e;throw e;}
          }
        } satisfies BrainAdapter)};
      }},()=>{throw Error("LEGACY_MODEL_MUST_NOT_RUN");});
      let outcome:string="CONTINUE_QUEUED",rounds=0;
      while(outcome==="CONTINUE_QUEUED"&&rounds++<20){
        const wake=await new ChatOutbox(pool,"test").claim(owner,taskId);
        expect(wake?.wake.taskId).toBe(taskId);
        const worker=makeWorker(); // restart the executor between every checkpoint
        outcome=await worker.consume(wake!.wake);
        if(fixtureError)throw fixtureError;
        expect(await makeWorker().consume(wake!.wake)).toBe("STALE");
      }
      expect(outcome).toBe("COMPLETED");
      expect(calls).toBe(plan.length+1);
      const {rows}=await pool.query<{status:string;n:number}>(`SELECT t.status,
        (SELECT count(*)::int FROM messages m WHERE m.user_id=t.user_id AND m.reply_to_id=t.source_message_id) AS n
        FROM tasks t WHERE t.id=$1 AND t.user_id=$2`,[taskId,owner]);
      expect(rows).toEqual([{status:"COMPLETED",n:1}]);
      const evidence=await pool.query<{status:string;response_ref:string}>("SELECT status,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key='CORE_CHAT_INVESTIGATION_V1' ORDER BY created_at",[owner]);
      expect(evidence.rows).toHaveLength(plan.length-1);
      expect(evidence.rows.every(r=>r.status==="CONFIRMED")).toBe(true);
      expect(evidence.rows.some(r=>JSON.parse(r.response_ref).value.status==="SAVED")).toBe(true);
      expect(evidence.rows.some(r=>JSON.parse(r.response_ref).value.reason==="DUPLICATE_REQUEST_NOT_REPEATED")).toBe(true);
      // Main resolved only once; subsequent direct reads use the same pinned SHA.
      expect(reads.filter(p=>p.endsWith("/commits/main"))).toHaveLength(1);
      expect(reads.filter(p=>p.endsWith("/commits/"+commit))).toHaveLength(7);
    }finally{vi.unstubAllGlobals();await pool.end();}
  },60000);
});
