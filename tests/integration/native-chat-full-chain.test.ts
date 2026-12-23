import {createHash,randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it,vi} from "vitest";
import {GOOGLE_ISSUER} from "../../src/server/auth/oidc.js";
import {createSession,issueCsrfToken} from "../../src/server/auth/session.js";
import type {Runtime} from "../../src/server/http/runtime.js";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {settleHeldChatReceiptOnly} from "../../src/server/queue/chat-receipt-only.js";
import {ChatExecutor} from "../../src/server/queue/chat-executor.js";
import {ChatOutbox} from "../../src/server/queue/outbox.js";
import {makeNativeChatSender} from "../../src/server/queue/native-chat-transport.js";
import {parseBrainStepResult,type BrainAdapter} from "../../src/server/models/brain-adapter.js";
import {makeExternalChatRuntime} from "../../src/server/queue/approved-external-read.js";

import {UploadService} from "../../src/server/storage/uploads.js";
import {PrivateObjectStore} from "../../src/server/storage/private-object-store.js";

const dbUrl="postgres://postgres:ci-password@localhost:5432/aion_ci";
const enabled=process.env.AION_AUTH_DB_TEST==="1";
if(enabled&&process.env.DATABASE_URL!==dbUrl)throw Error("DISPOSABLE_DB_REQUIRED");
type Wired={executor:ChatExecutor;outbox:ChatOutbox;send:ReturnType<typeof makeNativeChatSender>;probe:undefined};
const fixture=vi.hoisted(()=>({compose:null as null|((rt:Runtime,id:string)=>Wired),readPage:vi.fn(),uploads:null as UploadService|null}));
vi.mock("../../src/server/integrations/public-page/reader.js",()=>({readPublicPage:fixture.readPage}));
vi.mock("../../src/server/storage/upload-http.js",async load=>{
  const actual=await load<typeof import("../../src/server/storage/upload-http.js")>();
  return {...actual,uploadService:()=>fixture.uploads};
});
vi.mock("../../src/server/auth/pool.js",()=>{
  const {Pool}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>unknown};
  return {makeAuthPool:(url:string)=>{
    if(url!==dbUrl)throw Error("DISPOSABLE_DB_REQUIRED");
    // Use the CI loopback socket; certificate validation of hosted PG is outside this fixture.
    return new Pool({connectionString:dbUrl});
  }};
});
vi.mock("../../src/server/queue/platform-executor.js",async load=>{
  const actual=await load<typeof import("../../src/server/queue/platform-executor.js")>();
  return {...actual,platformExecutorConfigIssue:()=>null,composePlatformExecutor:async(rt:Runtime,id:string)=>fixture.compose?.(rt,id)??null};
});

describe.runIf(enabled)("isolated authenticated native chat chain",()=>{
  it.each(["plain","reset","receipt-isolated","legacy-receipt-isolated","pdf","repo-selected","repo-declined","page-selected","page-rendered","page-declined","file-verified","file-revoked","file-public-search","old-awl","native-only-rollback"] as const)("accepts and terminally completes %s through native chat",async mode=>{
    const file=mode.startsWith("file"),page=mode.startsWith("page"),linked=page||mode.startsWith("repo"),select=mode==="repo-selected"||mode==="page-selected"||mode==="page-rendered";
    const rendered=mode==="page-rendered";
    const pageUrl="https://docs.openai.com/reference";
    fixture.readPage.mockReset().mockImplementation(async url=>{
      expect(url).toBe(pageUrl);
      return {url,mediaType:"text/html",excerpt:rendered?"Loading…":"Synthetic page facts",coverage:"EXCERPT_ONLY"};
    });
    const ownerSub=randomUUID(),owner=randomUUID(),secret="synthetic-session-secret-never-hosted-123456";
    const flags={APP_ENV:"production",APP_ORIGIN:"https://fixture.invalid",AION_AUTH_DB_ENABLED:"1",
      DATABASE_URL:dbUrl,OWNER_GOOGLE_SUB:ownerSub,GOOGLE_CLIENT_ID:"fixture",GOOGLE_CLIENT_SECRET:"fixture",
      SESSION_SECRET:secret,MODEL_BRAIN_ID:"gpt-6.1-terra",AION_EXECUTOR_ENABLED:"1",
      // The synthetic BrainAdapter below intentionally exercises the legacy slot.
      AION_MANUAL_CHAT_MODELS_ENABLED:"0",
      AION_GATEWAY_HOMOLOGATED:"1",AION_JOURNAL_HOMOLOGATED:"1",AION_AWL_HOMOLOGATED:"0",
      AION_AWL_DEPENDENCIES_REVIEWED:"0",AION_ROUTINE_SWEEP_ENABLED:"1",AION_PAID_DISPATCH_HOMOLOGATED:"1",AION_CHAT_ADMISSION_ENABLED:"1",
      AION_HOSTED_CHAT_RECOVERY_ENABLED:"1",AION_NATIVE_CHAT_BACKGROUND_ENABLED:"1",
      AION_NATIVE_CHAT_BACKGROUND_KEY:"d".repeat(64),AION_SHARED_CORE_DISPATCH_ENABLED:"0"};
    if(linked)Object.assign(flags,{AION_OWNER_CHAT_PILOT_ENABLED:"1",AION_PAID_DISPATCH_HOMOLOGATED:"0",AION_CHAT_PUBLIC_GITHUB_ENABLED:"1",AION_CHAT_PUBLIC_PAGE_ENABLED:page?"1":"0"});
    if(file&&mode!=="file-public-search")Object.assign(flags,{AION_OWNER_CHAT_PILOT_ENABLED:"1",AION_PAID_DISPATCH_HOMOLOGATED:"0",AION_CHAT_FILE_SOURCES_ENABLED:"1"});
    const publicQuery="Miami public library hours";
    if(mode==="file-public-search")Object.assign(flags,{AION_CHAT_FILE_SOURCES_ENABLED:"1",
      AION_NATIVE_PUBLIC_SEARCH_ENABLED:"1",AION_SEARCH_ENABLED:"1",AION_SEARCH_HOMOLOGATED:"1",
      SITE_NAME:"aion-agent",OPENAI_BASE_URL:"https://gateway.fixture.invalid/v1",
      AION_HOMOLOGATED_GATEWAY_URL:"https://gateway.fixture.invalid/v1",NETLIFY_AI_GATEWAY_KEY:"fixture",
      AION_PRICE_VERSION:"synthetic-search-price",AION_SEARCH_TARIFF:JSON.stringify({
        modelId:flags.MODEL_BRAIN_ID,slotVersion:"terra:synthetic-search-price",pricingVersion:"synthetic-search-price",
        maxInitialInputTokens:5000,maxInputTokensPerToolCall:2000,maxOutputTokens:100,maxToolCalls:1,
        inputMicrousdPerMillion:1000,outputMicrousdPerMillion:10000,toolFeeMicrousdPerCall:50,
      })});
    if(rendered)Object.assign(flags,{AION_BROWSER_HOMOLOGATED:"1",AION_BROWSER_ENDPOINT:"https://browser.fixture.invalid/render",AION_BROWSER_TOKEN:"fixture-browser-key"});
    for(const [key,value] of Object.entries(flags))vi.stubEnv(key,value);
    let reads=0,browserReads=0;
    let enteredBrowser!:()=>void, releaseBrowser!:()=>void;
    const browserStart=new Promise<void>(resolve=>{enteredBrowser=resolve;});
    const browserRelease=new Promise<void>(resolve=>{releaseBrowser=resolve;});
    const commit="a".repeat(40),tree="b".repeat(40);
    vi.stubGlobal("fetch",async (url:URL,init:RequestInit)=>{
      if(rendered&&url.href==="https://browser.fixture.invalid/render"){
        browserReads++;
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-browser-key");
        expect(new Headers(init.headers).has("cookie")).toBe(false);
        expect(JSON.parse(String(init.body))).toMatchObject({url:pageUrl,session:"EPHEMERAL",forms:false,downloads:false,maxCostMicros:0});
        enteredBrowser();
        await browserRelease;
        return Response.json({status:"OK",finalUrl:pageUrl,excerpt:"Synthetic rendered page",costMicros:0,isolated:true});
      }
      if(!select||page||url.origin!=="https://api.github.com"||!url.pathname.startsWith("/repos/example/aion")||new Headers(init.headers).has("authorization"))
        throw Error("FIXTURE_NETWORK_FORBIDDEN");
      reads++;
      if(url.pathname.endsWith("/commits/main"))return Response.json({sha:commit,commit:{tree:{sha:tree}}});
      if(url.pathname.endsWith(tree))return Response.json({truncated:false,tree:[]});
      return Response.json({default_branch:"main",private:false});
    });
    vi.resetModules(); // Each case supplies a fresh owner and must not reuse the closed runtime pool.
    const {getRuntime}=await import("../../src/server/http/runtime.js");
    const {default:chat}=await import("../../netlify/functions/chat.js");
    const {default:background}=await import("../../netlify/functions/aion-chat-background.js");
    const {handleHostedEvent}=await import("../../src/server/queue/hosted-queue.js");
    const rt=getRuntime(),pool=rt.authPool;
    if(!pool)throw Error("FIXTURE_DB_NOT_BOUND");
    const {Client}=createRequire(import.meta.url)("pg") as {Client:new(x:{connectionString:string})=>{connect():Promise<void>;query(sql:string,args?:unknown[]):Promise<{rows:Record<string,unknown>[]}>;end():Promise<void>}};
    let restart:InstanceType<typeof Client>|undefined;
    const legacyHolder=randomUUID();
    try{
      await pool.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,$2,$3,'Synthetic','ACTIVE')",[owner,GOOGLE_ISSUER,ownerSub]);
      if(mode==="plain"&&process.env.AION_TEST_EXPECT_COLD_LOCK==="1"){
        expect((await pool.query("SELECT 1 FROM execution_locks WHERE lock_name='brain'")).rows).toHaveLength(0);
      }
      const bytes=new TextEncoder().encode("Arquivo sintético: os números do relatório são 19 e 23.");
      const sha256=createHash("sha256").update(bytes).digest("hex");
      let artifactId:string|undefined;
      if(file){
        const blobs=new Map<string,ArrayBuffer>(),partBytes=128;
        fixture.uploads=new UploadService(pool,new PrivateObjectStore({
          get:async key=>blobs.get(key)??null,
          set:async (key,value)=>{if(blobs.has(key))return {modified:false};blobs.set(key,value);return {modified:true};},
        },partBytes),{partBytes,maxUploadBytes:4096,ownerQuotaBytes:8192,ttlSeconds:3600});
        const draft=await fixture.uploads.create(owner,{displayName:"fixture.txt",mimeType:"text/plain",expectedBytes:bytes.length,purpose:"CHAT_TEXT"});
        await fixture.uploads.put(owner,draft.uploadId,1,bytes,sha256);
        expect((await fixture.uploads.complete(owner,draft.uploadId)).status).toBe("READY");
        artifactId=draft.artifactId;
      }
      const login=await createSession(rt.sessions,{userId:owner,now:Date.now(),secureSecret:secret,authenticatedAt:Date.now()-1000});
      const receipts=new Map<string,string>(), inbox:Request[]=[], waits:Promise<unknown>[]=[];
      const c={environment:"production" as const,ownerId:owner,slotVersion:"native-fixture",outputBudget:100,timeoutMs:1000,
        price:{version:"native-fixture-price",inputPerMillionMicros:1000000,outputPerMillionMicros:2000000},
        homologated:true,...(file?{openRange:(userId:string,id:string,offset:number,length:number,hash:string)=>fixture.uploads!.readTextRange(userId,id,offset,length,hash)}:{}),...(linked?{externalReads:makeExternalChatRuntime(pool,{ownerSub,origin:flags.APP_ORIGIN,secret,env:flags,nativeSourcesOnly:true})}:{}),limits:{dailyLimitMicrousd:1000,monthlyLimitMicrousd:1000,missionLimitMicrousd:1000}};
      expect(await new PostgresControls(pool,c.limits).setDispatch({userId:owner,enabled:true,requestId:randomUUID(),reason:"synthetic native fixture",enablePermitted:true,session:login.session})).toMatchObject({dispatchEnabled:true,controlEpoch:1});
      const journal=new BlobJournal({get:async k=>receipts.get(k)??null,set:async(k,v)=>{
        if(receipts.has(k))return {modified:false};receipts.set(k,v);return {modified:true};
      },list:async()=>({blobs:[...receipts.keys()].map(key=>({key}))})});
      let calls=0;
      const inputs:string[][]=[];
      const isolated=mode==="receipt-isolated"||mode==="legacy-receipt-isolated";
      const executor=new ChatExecutor(pool,journal,{...c,...(isolated?{autoContinue:mode==="receipt-isolated"}:{})},permit=>({
        getCapabilities:async()=>({supportsCancellation:false,supportedEfforts:[]}),
        estimateMaxCost:async()=>({currency:"USD",maximumMicros:100}),normalizeUsage:()=>undefined,cancel:async()=>"UNSUPPORTED",
        generateStep:async p=>{
          if(!await permit({operationId:p.operationId,maxCostMicrousd:100,pricingVersion:c.price.version}))throw Error("FIXTURE_DENIED");
          calls++;
          inputs.push(p.inputMessages.map(m=>m.text));
          if((mode==="reset"||mode==="legacy-receipt-isolated")&&calls===1||mode==="receipt-isolated"&&calls===2)
            throw Error("FIXTURE_UNCERTAIN_AFTER_PROVIDER_AUTHORIZATION");
          if(mode==="receipt-isolated"&&calls===1)return parseBrainStepResult(p.operationId,{operationId:p.operationId,status:"PARTIAL",
            contentSegments:[{text:"Visible partial fixture"}],proposals:[{kind:"RESPONSE",text:"Visible partial fixture",complete:false}],
            toolCalls:[],finishReason:"LENGTH",usage:{input:10,output:5},startedAt:new Date().toISOString()});
          if(calls===1&&file){
            expect(p.tools).toHaveLength(0);
            expect(p.inputMessages.some(m=>m.role==="TOOL"&&m.text.includes("19 e 23"))).toBe(true);
            expect(p.inputMessages.some(m=>m.role==="USER"&&m.text==="Compare os números no anexo")).toBe(true);
          }
          if(calls===1&&linked)expect(p.tools.map(t=>t.toolId)).toEqual(["aion_approved_external_read"]);
          if(calls===1&&select)return parseBrainStepResult(p.operationId,{operationId:p.operationId,status:"COMPLETE",
            contentSegments:[],toolCalls:[{toolId:"aion_approved_external_read",schemaVersion:"1",args:{}}],
            proposals:[],finishReason:"TOOL_PROPOSAL",usage:{input:10,output:5},startedAt:new Date().toISOString()});
          return parseBrainStepResult(p.operationId,{operationId:p.operationId,status:"COMPLETE",
            contentSegments:[{text:"Synthetic native receipt"}],toolCalls:[],proposals:[{kind:"RESPONSE",text:"Synthetic native receipt",complete:true}],finishReason:"STOP",
            usage:{input:10,output:5},startedAt:new Date().toISOString()});
        },
      } satisfies BrainAdapter));
      fixture.compose=(_rt,id)=>{if(id!==owner)throw Error("FIXTURE_OWNER_MISMATCH");return {executor,
        outbox:new ChatOutbox(pool,"production",false,false,true),probe:undefined,
        send:makeNativeChatSender(flags.APP_ORIGIN,flags,async(url,options)=>{
          inbox.push(new Request(url,options));return new Response(null,{status:202});
        })};};
      const http=(req:Request)=>chat(req,{waitUntil:(p:Promise<unknown>)=>{waits.push(p);}} as Parameters<typeof chat>[1]);
      const request=(path:string,method:string,auth=true,csrf=true)=>new Request(flags.APP_ORIGIN+path,{
        method,headers:{"content-type":"application/json",origin:flags.APP_ORIGIN,...(auth?{cookie:login.cookie.split(";")[0]!}:{}),
          ...(csrf?{"x-csrf-token":issueCsrfToken(secret,login.session.id)}:{})},
        ...(method==="POST"?{body:JSON.stringify({clientMessageId,text:mode==="pdf"?"Então quero um PDF revisado sobre Miami":file?"Compare os números no anexo":page?"Que informação dá pra tirar dessa página? "+pageUrl:linked?"Como esse código difere do nosso? https://github.com/example/aion":"Synthetic native admission",
          ...(file?{attachmentIds:[artifactId]}:linked?{externalRead:{input:page?{action:"web.publicPage",url:pageUrl}:{action:"github.repositorySnapshot",repo:"example/aion"},allowModelAccess:true,dispatchMode:"ON_REQUEST"}}:{})})}:{}),
      });
      if(select||file)await pool.query("DELETE FROM execution_locks WHERE lock_name='brain' AND owner IS NULL");
      else await pool.query("UPDATE execution_locks SET owner=$1 WHERE lock_name='brain' AND owner IS NULL",[legacyHolder]);
      const clientMessageId=randomUUID(),path="/api/v1/chat/messages";
      expect((await http(request(path,"POST",false))).status).toBe(401);
      expect((await http(request(path,"POST",true,false))).status).toBe(403);
      if(mode==="plain"){
        // Default-on manual admission must refuse an unpinned message even
        // when every configured menu route is unavailable.
        vi.stubEnv("AION_MANUAL_CHAT_MODELS_ENABLED","1");
        const unpinned=await http(request(path,"POST"));
        expect(unpinned.status).toBe(422);
        expect((await unpinned.json() as {error:{code:string}}).error.code).toBe("CHAT_MODEL_REQUIRED");
        vi.stubEnv("AION_MANUAL_CHAT_MODELS_ENABLED","0");
      }
      if(page){
        const initial=request(path,"POST"),wire=await initial.json() as {externalRead:{input:{url:string}}};
        wire.externalRead.input.url="https://openai.com/";
        expect((await http(new Request(initial.url,{method:"POST",headers:initial.headers,body:JSON.stringify(wire)}))).status).toBe(400);
      }
      if(file){
        const initial=request(path,"POST"),wire=await initial.json() as {attachmentIds:string[]};
        wire.attachmentIds=[randomUUID()];
        expect((await http(new Request(initial.url,{method:"POST",headers:initial.headers,body:JSON.stringify(wire)}))).status).toBe(404);
      }
      if(mode==="file-public-search"){
        const requestBody=(id:string,consent?:{query:string;confirmPublic:boolean})=>new Request(flags.APP_ORIGIN+path,{
          method:"POST",headers:request(path,"POST").headers,body:JSON.stringify({clientMessageId:id,
            text:"Compare os números no anexo",attachmentIds:[artifactId],...(consent?{publicSearch:consent}:{})}),
        });
        const privateId=randomUUID(),mixedId=randomUUID();
        const privateOnly=await http(requestBody(privateId));
        expect(privateOnly.status).toBe(202);
        const privateTask=(await privateOnly.json() as {data:{taskId:string}}).data.taskId;
        const unconfirmed=await http(requestBody(mixedId,{query:publicQuery,confirmPublic:false}));
        expect(unconfirmed.status).toBe(400);
        const consent={query:publicQuery,confirmPublic:true};
        expect((await http(requestBody(mixedId,{...consent,query:"Compare os números no anexo"}))).status).toBe(400);
        const mixed=await http(requestBody(mixedId,consent));
        expect(mixed.status).toBe(202);
        const mixedReceipt=(await mixed.json() as {data:{taskId:string;messageId:string}}).data;
        const retry=await http(requestBody(mixedId,consent));
        expect(retry.status).toBe(202);
        expect(await retry.json()).toMatchObject({data:mixedReceipt});
        expect((await http(requestBody(mixedId,{...consent,query:"Orlando public library hours"}))).status).toBe(409);
        expect((await http(requestBody(mixedId))).status).toBe(409);
        await Promise.all(waits);
        expect(inbox).toHaveLength(1); // Private turn ahead; retry is not a new wake.
        const persisted=await pool.query(`SELECT id,acceptance->'externalRead' AS grant,
          acceptance->'chatReferences'->'files' AS files
          FROM tasks WHERE user_id=$1 AND kind='CHAT' ORDER BY CASE WHEN id=$2 THEN 0 ELSE 1 END`,[owner,privateTask]);
        const filePin=expect.arrayContaining([expect.objectContaining({id:artifactId,sha256,bytes:bytes.length})]);
        expect(persisted.rows).toEqual([
          {id:privateTask,grant:null,files:filePin},
          {id:mixedReceipt.taskId,grant:expect.objectContaining({
            input:{action:"web.publicSearch",query:publicQuery},
            sessionId:login.session.id,explicitPublicQuery:true,dispatchMode:"ON_REQUEST",
          }),files:filePin},
        ]);
        expect(calls).toBe(0);
        expect(reads).toBe(0);
        return;
      }
      const accepted=await http(request(path,"POST"));
      expect(accepted.status).toBe(202);
      const {data:{taskId}}=await accepted.json() as {data:{taskId:string}};
      await Promise.all(waits);
      expect(inbox).toHaveLength(1);
      if(isolated){
        const oldWake=inbox[0]!.clone();
        await background(oldWake.clone());
        if(mode==="receipt-isolated"){
          expect(inbox).toHaveLength(2);
          await background(inbox[1]!.clone());
        }
        const beforeNext=calls;
        expect(beforeNext).toBe(mode==="receipt-isolated"?2:1);
        const {rows:[held]}=await pool.query<{lock_name:string;operation:string;legacy:string}>(`
          SELECT l.lock_name,o.id AS operation,'chat:'||t.conversation_id::text AS legacy
          FROM tasks t JOIN operations o ON o.user_id=t.user_id AND o.task_id=t.id
          JOIN execution_locks l ON l.owner=o.id::text
          WHERE t.id=$1 AND t.status='RECONCILING' AND o.status='UNCERTAIN'`,[taskId]);
        expect(held?.lock_name).toBe("chat-turn:"+taskId);
        if(mode==="legacy-receipt-isolated")await pool.query("UPDATE execution_locks SET lock_name=$2 WHERE lock_name=$1",[held!.lock_name,held!.legacy]);
        const next=await http(new Request(flags.APP_ORIGIN+path,{method:"POST",headers:request(path,"POST").headers,
          body:JSON.stringify({clientMessageId:randomUUID(),text:"Fresh question, same conversation"})}));
        expect(next.status).toBe(202);
        const {data:{taskId:nextTask}}=await next.json() as {data:{taskId:string}};
        await Promise.all(waits);
        expect(inbox).toHaveLength(beforeNext+1);
        await background(oldWake.clone());
        await background(inbox.at(-1)!.clone());
        await background(inbox.at(-1)!.clone());
        expect(calls).toBe(beforeNext+1);
        expect(inputs.at(-1)).toContain("Synthetic native admission");
        const res=await pool.query(`SELECT t.status,(SELECT count(*)::int FROM cost_ledger l JOIN operations o
          ON o.id=l.operation_id AND o.user_id=l.user_id WHERE o.task_id=t.id) AS charges FROM tasks t WHERE t.id IN ($1,$2) ORDER BY t.created_at`,[taskId,nextTask]);
        expect(res.rows).toEqual([{status:"RECONCILING",charges:mode==="receipt-isolated"?1:0},{status:"COMPLETED",charges:1}]);
        expect((await pool.query("SELECT status FROM budget_reservations WHERE operation_id=$1",[held!.operation])).rows).toEqual([{status:"UNCERTAIN"}]);
        const history=JSON.stringify(await (await http(request(path,"GET"))).json());
        expect(history).toContain("Synthetic native admission");
        expect(history).toContain("Fresh question, same conversation");
        if(mode==="receipt-isolated"){
          const segments=await pool.query(`SELECT s.content_text FROM message_segments s JOIN tasks t
            ON t.user_id=s.user_id AND t.result_ref=s.message_id::text WHERE t.id=$1 ORDER BY s.segment_no`,[taskId]);
          expect(segments.rows).toEqual([{content_text:"Visible partial fixture"}]);
        }
        const {operation,lock_name,legacy}=held!;
        const intent=await journal.getIntent(operation,1);
        expect(intent?.state).toBe("RECORDED");
        const meta={reservationId:String(intent!.metadata.reservationId),pricingVersion:c.price.version};
        await journal.appendReceipt({operationId:operation,attemptNo:1,state:"UNCERTAIN",recordedAt:Date.now(),metadata:meta});
        await journal.appendLateReceipt({operationId:operation,attemptNo:1,recordedAt:Date.now(),
          ...meta,actualMicrousd:12,accuracy:"REPORTED",resultHash:"a".repeat(64)});
        const holder=mode==="legacy-receipt-isolated"?legacy:lock_name;
        expect(await settleHeldChatReceiptOnly(pool,journal,owner,holder)).toBe(true);
        expect(await settleHeldChatReceiptOnly(pool,journal,owner,holder)).toBe(false);
        expect((await pool.query("SELECT status FROM tasks WHERE id=$1",[taskId])).rows).toEqual([{status:"PARTIAL"}]);
        expect((await pool.query("SELECT count(*)::int AS charges FROM cost_ledger WHERE operation_id=$1",[operation])).rows).toEqual([{charges:1}]);
        expect(calls).toBe(beforeNext+1);
        return;
      }
      if(mode==="reset"){
        const oldWake=inbox[0]!.clone();
        await background(oldWake.clone());
        expect(calls).toBe(1);
        const pending=(await pool.query<{reservation:string;lock_name:string;operation:string}>(`
          SELECT r.status AS reservation,l.lock_name,o.id AS operation
          FROM operations o JOIN budget_reservations r ON r.user_id=o.user_id AND r.operation_id=o.id
          JOIN execution_locks l ON l.owner=o.id::text WHERE o.user_id=$1 AND o.task_id=$2`,[owner,taskId])).rows;
        expect(pending).toHaveLength(1);
        expect(pending[0]?.reservation).toBe("UNCERTAIN");
        const archived=(csrf:boolean)=>new Request(flags.APP_ORIGIN+"/api/v1/chat/reset",{
          method:"POST",headers:request(path,"POST",true,csrf).headers,body:'{"confirm":"ARCHIVE_ACCOUNT_CHAT"}'});
        expect((await http(archived(false))).status).toBe(403);
        expect(await (await http(archived(true))).json()).toMatchObject({data:{archived:true}});
        expect(await (await http(archived(true))).json()).toMatchObject({data:{archived:false}});
        expect(await (await http(request(path,"GET"))).json()).toMatchObject({data:{messages:[]}});
        const fresh=new Request(flags.APP_ORIGIN+path,{method:"POST",headers:request(path,"POST").headers,
          body:JSON.stringify({clientMessageId:randomUUID(),text:"Fresh account chat after reset"})});
        const next=await http(fresh);
        expect(next.status).toBe(202);
        const newTask=(await next.json() as {data:{taskId:string}}).data.taskId;
        await Promise.all(waits);
        expect(inbox).toHaveLength(2);
        await background(oldWake.clone());
        expect(calls).toBe(1);
        await background(inbox[1]!.clone());
        await background(inbox[1]!.clone());
        expect(calls).toBe(2);
        expect(inputs[1]).not.toContain("Synthetic native admission");
        const proof=await pool.query(`SELECT t.status,(SELECT count(*)::int FROM cost_ledger l JOIN operations o ON o.id=l.operation_id AND o.user_id=l.user_id WHERE o.task_id=t.id) AS charges FROM tasks t WHERE t.id=$1`,[newTask]);
        expect(proof.rows).toEqual([{status:"COMPLETED",charges:1}]);
        expect((await pool.query("SELECT owner FROM execution_locks WHERE lock_name=$1",[pending[0]!.lock_name])).rows).toEqual([{owner:pending[0]!.operation}]);
        expect((await pool.query("SELECT status FROM budget_reservations WHERE operation_id=$1",[pending[0]!.operation])).rows).toEqual([{status:"UNCERTAIN"}]);
        return;
      }
      if(mode==="file-revoked"){
        const {rows:[project]}=await pool.query<{id:string}>("INSERT INTO projects(user_id,name,slug,status) VALUES($1,'Other scope','other-scope','ACTIVE') RETURNING id",[owner]);
        await pool.query("UPDATE artifacts SET project_id=$2 WHERE id=$1",[artifactId,project!.id]);
        await background(inbox[0]!.clone());await background(inbox[0]!.clone());
        expect(calls).toBe(0);
        const task=await http(request("/api/v1/tasks/"+taskId,"GET"));
        expect(await task.json()).toMatchObject({data:{status:"BLOCKED"}});
        expect((await pool.query("SELECT result_ref FROM tasks WHERE id=$1",[taskId])).rows).toEqual([{result_ref:null}]);
        return;
      }
      if(mode==="old-awl"||mode==="native-only-rollback"){
        const before=await pool.query("SELECT acceptance->>'chatWakeTransport' AS transport FROM tasks WHERE id=$1",[taskId]);
        expect(before.rows).toEqual([{transport:"netlify-background-v1"}]);
        const wake=await inbox[0]!.clone().json();
        expect(await handleHostedEvent("aion.chat.wake.v1",wake,process.env,"awl")).toBe("STALE");
        expect(calls).toBe(0);
        vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_ENABLED","0");
        vi.stubEnv("AION_AWL_HOMOLOGATED","1");
        vi.stubEnv("AION_AWL_DEPENDENCIES_REVIEWED","1");
        const fresh=new Request(flags.APP_ORIGIN+path,{method:"POST",headers:request(path,"POST").headers,
          body:JSON.stringify({clientMessageId:randomUUID(),text:"No AWL fallback"})});
        expect((await http(fresh)).status).toBe(503);
        expect((await (await http(request(path,"GET"))).json())).toMatchObject({data:{admissionEnabled:false,admissionDiagnostic:"NATIVE_CHAT_RECOVERY"}});
        expect((await http(request(path,"POST"))).status).toBe(202);
        expect((await new ChatOutbox(pool,"production",false,false,true,false).claim(owner,taskId))).toBeNull();
        expect(await handleHostedEvent("aion.chat.wake.v1",wake,process.env,"awl")).toBe("STALE");
        if(mode==="old-awl"){
          // Model a row accepted by the old deployment, which had no transport marker.
          await pool.query("UPDATE tasks SET acceptance=acceptance-'chatWakeTransport' WHERE id=$1",[taskId]);
          expect(await handleHostedEvent("aion.chat.wake.v1",wake,process.env,"awl")).toBe("COMPLETED");
          expect(await handleHostedEvent("aion.chat.wake.v1",wake,process.env,"awl")).toBe("STALE");
        }
        vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_ENABLED","1");
        await background(inbox[0]!.clone());await background(inbox[0]!.clone());
        expect(calls).toBe(1);
        const proof=await pool.query("SELECT status,(SELECT count(*)::int FROM cost_ledger l JOIN operations o ON o.id=l.operation_id AND o.user_id=l.user_id WHERE o.task_id=t.id) AS charges FROM tasks t WHERE t.id=$1",[taskId]);
        expect(proof.rows).toEqual([{status:"COMPLETED",charges:1}]);
        return;
      }
      if(rendered){
        await background(inbox[0]!.clone());
        expect(inbox).toHaveLength(2);
        const original=inbox[1]!.clone();
        const pending=background(original.clone());
        try{
          await Promise.race([browserStart,pending.then(()=>{throw Error("FIXTURE_BROWSER_NOT_STARTED");})]);
          const snapshot=await (await http(request(path,"GET"))).json();
          expect(snapshot).toMatchObject({data:{messages:[expect.objectContaining({searchStatus:expect.stringContaining("Usando o navegador")})]}});
          const next=await http(new Request(flags.APP_ORIGIN+path,{method:"POST",headers:request(path,"POST").headers,
            body:JSON.stringify({clientMessageId:randomUUID(),text:"A different question while browsing"})}));
          expect(next.status).toBe(202);
          const {data:{taskId:nextTask}}=await next.json() as {data:{taskId:string}};
          await Promise.all(waits);
          expect(inbox).toHaveLength(3);
          await background(inbox[2]!.clone());
          expect(await (await http(request("/api/v1/tasks/"+nextTask,"GET"))).json()).toMatchObject({data:{status:"COMPLETED"}});
          expect(calls).toBe(2);
        }finally{
          releaseBrowser();
          await pending;
        }
        await background(original.clone());
        expect(browserReads).toBe(1);
        // Explicit semantic navigation uses the configured renderer first.
        // A successful rendered receipt must not perform an extra static fetch.
        expect(fixture.readPage).not.toHaveBeenCalled();
        expect(calls).toBe(3);
        expect(inputs[2]?.some(text=>text.includes("Synthetic rendered page")&&text.includes("RENDERED_EXCERPT"))).toBe(true);
        expect(await (await http(request("/api/v1/tasks/"+taskId,"GET"))).json()).toMatchObject({data:{status:"COMPLETED"}});
        const {rows:[done]}=await pool.query<{phase:string|null}>("SELECT acceptance->>'chatBrowserActive' AS phase FROM tasks WHERE id=$1",[taskId]);
        expect(done?.phase).toBeNull();
        return;
      }
      const second=await http(request(path,"POST"));
      expect(second.status).toBe(202);
      expect((await second.json() as {data:{taskId:string}}).data.taskId).toBe(taskId);
      const nextRequest=new Request(flags.APP_ORIGIN+path,{method:"POST",
        headers:request(path,"POST").headers,
        body:JSON.stringify({clientMessageId:randomUUID(),text:"Follow up before first response"})});
      const queued=await http(nextRequest);
      expect(queued.status).toBe(202);
      const {data:{taskId:nextTaskId}}=await queued.json() as {data:{taskId:string}};
      await Promise.all(waits);
      expect(inbox).toHaveLength(1);
      expect(calls).toBe(0);
      const signed=inbox[0]!;
      await background(new Request(signed.url,{method:"POST",headers:{"content-type":"application/json"},body:await signed.clone().text()}));
      expect(calls).toBe(0);
      await background(signed.clone());
      await background(signed.clone());
      expect(calls).toBe(1);
      expect(inbox).toHaveLength(2);
      await background(inbox[1]!.clone());
      await background(inbox[1]!.clone());
      if(select){
        expect(inbox).toHaveLength(3);
        expect(inputs[1]?.some(text=>page?text.includes("Synthetic page facts")&&text.includes("EXCERPT_ONLY"):text.includes(commit)&&text.includes("FIRST_PASS_ONLY"))).toBe(true);
        await background(inbox[2]!.clone());
        await background(inbox[2]!.clone());
      }
      expect(calls).toBe(select?3:2);
      expect(reads).toBe(select&&!page?3:0);
      expect(fixture.readPage).toHaveBeenCalledTimes(select&&page?1:0);
      expect(inputs[0]).not.toContain("Follow up before first response");
      expect(inputs[select?2:1]).toContain("Synthetic native receipt");
      const nextView=await http(request("/api/v1/tasks/"+nextTaskId,"GET"));
      expect(await nextView.json()).toMatchObject({data:{status:"COMPLETED",resultRef:expect.any(String)}});
      expect((await pool.query("SELECT owner FROM execution_locks WHERE lock_name='brain'")).rows)
        .toEqual(select||file?[]:[{owner:legacyHolder}]);
      await pool.query("UPDATE execution_locks SET owner=NULL WHERE lock_name='brain' AND owner=$1",[legacyHolder]);
      const task=await http(request("/api/v1/tasks/"+taskId,"GET"));
      expect(await task.json()).toMatchObject({data:{status:"COMPLETED",resultRef:expect.any(String)}});
      restart=new Client({connectionString:dbUrl});await restart.connect();
      const checked=await restart.query("SELECT t.result_ref,t.status,(t.acceptance->'externalReadDeclined') AS declined,(SELECT count(*)::int FROM cost_ledger l JOIN operations o ON o.id=l.operation_id AND o.user_id=l.user_id WHERE o.task_id=t.id) AS charges FROM tasks t WHERE t.id=$1",[taskId]);
      if(mode==="pdf"){
        expect(inputs[0]?.some(text=>text.includes("automatic PDF rendering"))).toBe(true);
        const jobs=await restart.query("SELECT payload->'chatDocumentV1' AS doc FROM outbox WHERE user_id=$1 AND event_type='ARTIFACT_PRODUCE'",[owner]);
        expect(jobs.rows).toEqual([{doc:{kind:"pdf",source:expect.objectContaining({taskId,messageId:checked.rows[0]?.result_ref})}}]);
      }
      expect(checked.rows).toEqual([{result_ref:expect.any(String),status:"COMPLETED",declined:linked&&!select?true:null,charges:select?2:1}]);
    }finally{await pool.query("UPDATE execution_locks SET owner=NULL WHERE lock_name='brain' AND owner=$1",[legacyHolder]);fixture.compose=null;fixture.uploads=null;await restart?.end();vi.unstubAllGlobals();vi.unstubAllEnvs();await (pool as typeof pool&{end():Promise<void>}).end();}
  },15000);
});
