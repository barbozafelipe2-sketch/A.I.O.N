import {executeFromChat,recent} from "../../src/server/integrations/search/service.js";
import {planSearch,reserveSearch,recordSearchCost} from "../../src/server/integrations/search/accounting.js";
import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {vi,afterAll,beforeAll,describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {BlobJournal} from "../../src/server/journal/blob-journal.js";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import {DurableDispatch} from "../../src/server/budget/durable-dispatch.js";
const enabled=process.env.AION_AUTH_DB_TEST==="1",url=process.env.DATABASE_URL;
if(enabled&&url!=="postgres://postgres:ci-password@localhost:5432/aion_ci")throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>Pool};
let db:Pool;
const owner=randomUUID();
const limits={dailyLimitMicrousd:1000,monthlyLimitMicrousd:1000,missionLimitMicrousd:1000};
const lease={worker:"fixture-paid-proof",taskFence:1,stepFence:1};
const data=new Map<string,string>();
const driver={get:async(k:string)=>data.get(k)??null,set:async(k:string,v:string)=>{if(data.has(k))return {modified:false};data.set(k,v);return {modified:true};},list:async()=>({blobs:[...data.keys()].map(key=>({key}))})};
const journal=new BlobJournal(driver);
async function fixture(hash:string){
  const {rows:[t]}=await db.query<{id:string}>("INSERT INTO tasks(user_id,kind,title,objective,acceptance,status,lease_owner,lease_until,fence) VALUES($1,'CHAT','Fixture','Test','{}','RUNNING',$2,clock_timestamp()+interval '10 minutes',1) RETURNING id",[owner,lease.worker]);
  const {rows:[p]}=await db.query<{id:string}>("INSERT INTO plan_versions(user_id,task_id,version_no,objective,expected_result,criteria,dependencies,constraints,hypotheses,strategy,alternatives,estimated_cost_microusd,review_condition,reason) VALUES($1,$2,1,'test','test','[]','[]','[]','[]','test','[]',100,'test','test') RETURNING id",[owner,t!.id]);
  const {rows:[s]}=await db.query<{id:string}>("INSERT INTO steps(user_id,task_id,plan_version_id,step_key,kind,status,lease_owner,lease_until,fence) VALUES($1,$2,$3,'brain','SEARCH','RUNNING',$4,clock_timestamp()+interval '10 minutes',1) RETURNING id",[owner,t!.id,p!.id,lease.worker]);
  const {rows:[o]}=await db.query<{id:string}>("INSERT INTO operations(user_id,task_id,step_id,tool_id,tool_version,params_hash,risk,status,correlation_key) VALUES($1,$2,$3,'gateway.web_search',1,$5,'LOW','PREPARED',$4) RETURNING id",[owner,t!.id,s!.id,randomUUID(),hash]);
  return {operationId:o!.id,userId:owner,expectedEpoch:1,lease};
}
describe.runIf(enabled)("Search accounting, no provider network",()=>{
  beforeAll(async()=>{db=new Pg({connectionString:url!});
    await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'https://accounts.google.com',$2,'Fixture','ACTIVE')",[owner,owner]);
    await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,control_epoch,changed_by) VALUES($1,true,1,'fixture')",[owner]);
  });
  afterAll(async()=>{if(db)await db.end();});

  it("binds an old search receipt to the same user, kind and query",async()=>{
    const id=randomUUID(),session=randomUUID(),query="public fixture search";
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at,last_seen_at) VALUES($1,$2,$3,now()+interval '1 hour',now())",[session,owner,randomUUID()]);
    const tariff={modelId:"fixture",slotVersion:"local",maxToolCalls:1,maxOutputTokens:100,
      pricingVersion:"search-v1",maxInitialInputTokens:5000,maxInputTokensPerToolCall:2000,
      inputMicrousdPerMillion:1000,outputMicrousdPerMillion:10000,toolFeeMicrousdPerCall:50};
    const plan=planSearch(query,tariff,tariff);
    if(plan.status!=="PREPARED")throw Error("BAD_FIXTURE");
    const ctx={user:owner,pool:db,session,secret:"fixture",limits,
      gateway:{endpoint:new URL("https://example.invalid"),key:"fixture",tariff}};
    await db.query(`INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,status,created_at)
      SELECT CASE WHEN i=0 THEN $1::uuid ELSE gen_random_uuid() END,$2,'PUBLIC_SEARCH','Fixture','Test',$3::jsonb,
        'BLOCKED',now()-((21-i)*interval '1 minute') FROM generate_series(0,21) i`,[id,owner,JSON.stringify({paramsHash:plan.paramsHash})]);
    expect((await recent(db,owner)).some(row=>row.id===id)).toBe(false);
    expect(await recent(db,owner,id)).toMatchObject([{id,status:"BLOCKED"}]);
    expect(await recent(db,randomUUID(),id)).toEqual([]);
    expect(await executeFromChat(ctx,query,id)).toBe(id);
    await expect(executeFromChat(ctx,"different public search",id)).rejects.toThrow("SEARCH_RECEIPT_CONFLICT");
    await db.query("UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[owner,session]);
    await expect(executeFromChat(ctx,query,id)).rejects.toThrow("CONSENT_INVALID");
    expect((await db.query("SELECT id FROM operations WHERE task_id=$1",[id])).rows).toEqual([]);
  });

  it("binds the public query, enforces budget and settles once across concurrent retries",async()=>{
    const plan={modelId:"fixture",slotVersion:"local",maxToolCalls:1,maxOutputTokens:100};
    const tariff={...plan,pricingVersion:"search-v1",maxInitialInputTokens:5000,maxInputTokensPerToolCall:2000,
      inputMicrousdPerMillion:1000,outputMicrousdPerMillion:10000,toolFeeMicrousdPerCall:50};
    const query="public fixture search";
    const prepared=planSearch(query,plan,tariff);
    if(prepared.status!=="PREPARED")throw Error("BAD_FIXTURE");
    const input=await fixture(prepared.paramsHash);
    const controls=new PostgresControls(db,limits);
    await expect(reserveSearch(db,journal,controls,input,"changed",plan,tariff)).rejects.toThrow("SEARCH_SCOPE_MISMATCH");
    const low=new PostgresControls(db,{...limits,dailyLimitMicrousd:57});
    await expect(reserveSearch(db,journal,low,input,query,plan,tariff)).rejects.toThrow("INSUFFICIENT_BUDGET");
    const start=()=>reserveSearch(db,journal,controls,input,query,plan,tariff);
    const race=await Promise.allSettled([start(),start()]);
    const winners=race.filter(r=>r.status==="fulfilled");
    expect(winners).toHaveLength(1);
    const {ref}=winners[0]!.value;
    expect((await journal.getIntent(ref.operationId,1))?.maxCostMicrousd).toBe(58);
    await expect(recordSearchCost(db,journal,{...ref,userId:randomUUID()},30)).rejects.toThrow("SEARCH_SCOPE_MISMATCH");
    const settle=()=>recordSearchCost(db,journal,ref,30);
    const results=await Promise.all([settle(),settle()]);
    expect(results.filter(r=>r.status==="SETTLED"&&!r.duplicate)).toHaveLength(1);
    await expect(recordSearchCost(db,journal,ref,31)).rejects.toThrow("JOURNAL_CONFLICT");
    expect((await db.query("SELECT category,amount_microusd::int AS amount FROM cost_ledger WHERE user_id=$1",[owner])).rows)
      .toEqual([{category:"SEARCH",amount:30}]);
    expect([...data.values()].join("")).not.toContain(query);
    await expect(new DurableDispatch(db,journal).settle(ref)).rejects.toThrow("OPERATION_NOT_SUPPORTED");
    const second=await reserveSearch(db,journal,controls,await fixture(prepared.paramsHash),query,plan,tariff);
    expect(await recordSearchCost(db,journal,second.ref,null)).toEqual({status:"UNCERTAIN"});
    expect((await db.query("SELECT status FROM budget_reservations WHERE id=$1",[second.ref.reservationId])).rows)
      .toEqual([{status:"UNCERTAIN"}]);
    await expect(recordSearchCost(db,journal,second.ref,20)).rejects.toThrow("LATE_SEARCH_EVIDENCE_REQUIRED");
    const late=()=>recordSearchCost(db,journal,second.ref,20,"a".repeat(64));
    expect(await late()).toMatchObject({status:"SETTLED",duplicate:false});
    expect(await late()).toMatchObject({status:"SETTLED",duplicate:true});
    expect((await db.query("SELECT spent_microusd::int AS spent,reserved_microusd::int AS held FROM budget_buckets WHERE user_id=$1",[owner])).rows)
      .toEqual([{spent:50,held:0},{spent:50,held:0}]);
  });
  it("executes a fresh local-hours search and settles exactly once",async()=>{
    const id=randomUUID(),session=randomUUID(),query="Quais restaurantes estão abertos agora em Miami?";
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at,last_seen_at) VALUES($1,$2,$3,now()+interval '1 hour',now())",[session,owner,randomUUID()]);
    const tariff={modelId:"fixture",slotVersion:"terra:search-v1",maxToolCalls:1,maxOutputTokens:100,
      pricingVersion:"search-v1",maxInitialInputTokens:5000,maxInputTokensPerToolCall:2000,
      inputMicrousdPerMillion:1000,outputMicrousdPerMillion:10000,toolFeeMicrousdPerCall:50};
    const {makeExternalChatRuntime,nativeSearchGrant}=await import("../../src/server/queue/approved-external-read.js");
    const consent=nativeSearchGrant(query,{id:session,expiresAt:Date.now()+60000})!;
    await db.query("INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,status,lease_owner,lease_until,fence) VALUES($1,$2,'CHAT','Fixture','Test',$3::jsonb,'RUNNING',$4,now()+interval '5 minutes',1)",
      [id,owner,JSON.stringify({externalRead:consent}),lease.worker]);
    const runtime=makeExternalChatRuntime(db,{origin:"https://example.invalid",ownerSub:owner,secret:"fixture",
      search:{modelId:"fixture",limits},env:{AION_SEARCH_TARIFF:JSON.stringify(tariff),AION_PRICE_VERSION:"search-v1",
        OPENAI_BASE_URL:"https://example.invalid",AION_HOMOLOGATED_GATEWAY_URL:"https://example.invalid",
        NETLIFY_AI_GATEWAY_KEY:"fixture",APP_ENV:"production",SITE_NAME:"aion-agent",AION_NATIVE_PUBLIC_SEARCH_ENABLED:"1",
        AION_SEARCH_ENABLED:"1",AION_SEARCH_HOMOLOGATED:"1",AION_GATEWAY_HOMOLOGATED:"1",AION_JOURNAL_HOMOLOGATED:"1",
        AION_PAID_DISPATCH_HOMOLOGATED:"1",AION_EXECUTOR_ENABLED:"1"}});
    const run=()=>runtime.execute({...lease,userId:owner,taskId:id,projectId:null},consent);
    vi.spyOn(await import("../../src/server/journal/blob-journal.js"),"netlifyIndependentJournal").mockReturnValue(journal);
    const stored=new Map<string,Uint8Array>();
    vi.spyOn(await import("../../src/server/storage/private-object-store.js"),"netlifyPrivateObjects").mockReturnValue({
      put:async(_key:unknown,bytes:Uint8Array)=>{stored.set(id,bytes);return {sha256:"a".repeat(64)};},
      read:async()=>stored.get(id)
    } as unknown as ReturnType<typeof import("../../src/server/storage/private-object-store.js").netlifyPrivateObjects>);
    const post=vi.fn(async()=>Response.json({status:"completed",usage:{input_tokens:40,output_tokens:30},output:[
      {type:"web_search_call",status:"completed",action:{type:"search"}},
      {type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:"Open until 4 AM",
        annotations:[{type:"url_citation",url:"https://example.com/hours",title:"Hours"}]}]}]}));
    vi.stubGlobal("fetch",post);
    try{
      const receipt=await run();
      const {result}=JSON.parse(receipt.text);
      expect(result).toMatchObject({status:"SOURCES_AVAILABLE",summary:"Open until 4 AM"});
      expect(await recent(db,owner,result.receiptId)).toMatchObject([{status:"COMPLETED",amount:"52"}]);
      expect((await run()).hash).toBe(receipt.hash);
      expect(post).toHaveBeenCalledTimes(1);
    }finally{vi.restoreAllMocks();vi.unstubAllGlobals();}
  });

});
