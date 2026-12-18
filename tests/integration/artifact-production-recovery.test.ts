import {createHash,randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {afterEach,describe,expect,it,vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {GOOGLE_ISSUER} from "../../src/server/auth/oidc.js";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import {enqueueProduction,consumeProduction} from "../../src/server/artifacts/production-queue.js";
import {chatExport} from "../../src/server/artifacts/chat-export.js";
import {createSession,issueCsrfToken} from "../../src/server/auth/session.js";
import {readPrivate} from "../../src/server/artifacts/delivery.js";

const driver=vi.hoisted(()=>({
  blobs:new Map<string,ArrayBuffer>(),
  beforeSet:undefined as undefined|((key:string)=>Promise<void>),
  beforeGet:undefined as undefined|((key:string)=>void),
}));
const auth=vi.hoisted(()=>({pool:null as unknown}));
vi.mock("../../src/server/auth/pool.js",()=>({
  makeAuthPool:(url:string)=>{
    if(url!==dbUrl||!auth.pool)throw Error("DISPOSABLE_DB_REQUIRED");
    return auth.pool;
  },
}));
vi.mock("../../src/server/storage/private-object-store.js",async load=>{
  const actual=await load<typeof import("../../src/server/storage/private-object-store.js")>();
  return {...actual,netlifyPrivateObjects:(limit:number)=>new actual.PrivateObjectStore({
    async get(key){driver.beforeGet?.(key);return driver.blobs.get(key)??null;},
    async set(key,value){
      await driver.beforeSet?.(key);
      if(driver.blobs.has(key))return {modified:false};
      driver.blobs.set(key,value);return {modified:true};
    },
  },limit)};
});

const dbUrl="postgres://postgres:ci-password@localhost:5432/aion_ci";
const enabled=process.env.AION_AUTH_DB_TEST==="1";
if(enabled&&process.env.DATABASE_URL!==dbUrl)throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(o:{connectionString:string})=>Pool};
afterEach(()=>{vi.unstubAllEnvs();driver.blobs.clear();driver.beforeGet=undefined;driver.beforeSet=undefined;});

async function fixture(chat=false){
  const db=new Pg({connectionString:dbUrl});
  const user=randomUUID(),subject=randomUUID(),taskRef=randomUUID();
  let id:string=randomUUID();
  try{
    vi.stubEnv("AION_F07_ARTIFACTS_ENABLED","1");
    vi.stubEnv("AION_F07_PRODUCTION_QUEUE_ENABLED","1");
    vi.stubEnv("AION_ROUTINE_SWEEP_ENABLED","1");
    await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,$2,$3,'Isolated artifact','ACTIVE')",[user,GOOGLE_ISSUER,subject]);
    const messageId=randomUUID(), prompt=randomUUID(), conversation=randomUUID(), generation=randomUUID();
    if(chat){
      vi.stubEnv("AION_F07_CHAT_EXPORT_ENABLED","1");
      await db.query("INSERT INTO conversations(id,user_id,kind) VALUES($1,$2,'MAIN')",[conversation,user]);
      await db.query("INSERT INTO messages(id,user_id,conversation_id,role,status,seq,content_text) VALUES($1,$2,$3,'USER','RECEIVED',1,'Synthetic prompt')",[prompt,user,conversation]);
      await db.query("INSERT INTO messages(id,user_id,conversation_id,role,status,seq,reply_to_id,generation_id) VALUES($1,$2,$3,'ASSISTANT','COMPLETE',2,$4,$5)",[messageId,user,conversation,prompt,generation]);
      await db.query("INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,status,conversation_id,source_message_id,result_ref) VALUES($1,$2,'CHAT','Fixture','Fixture',jsonb_build_object('documentMissionV1','pdf'),'COMPLETED',$3,$4,$5)",[taskRef,user,conversation,prompt,messageId]);
    }else await db.query("INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,status) VALUES($1,$2,'CHAT','Fixture','Fixture','{}','COMPLETED')",[taskRef,user]);
    await new PostgresControls(db,{dailyLimitMicrousd:1000,monthlyLimitMicrousd:1000,missionLimitMicrousd:1000})
      .setDispatch({userId:user,enabled:true,requestId:randomUUID(),reason:"isolated",enablePermitted:true});
    const value=Array.from({length:256},(_,i)=>"Paragrafo de teste "+String(i+1).padStart(3,"0"));
    const input={id,taskRef,kind:"pdf",source:"generate",name:"fixture.pdf",value};
    if(chat){
      const text=value.join("\n\n");
      await db.query("INSERT INTO message_segments(user_id,message_id,segment_no,content_text,sha256) VALUES($1,$2,1,$3,$4)",[user,messageId,text,createHash("sha256").update(text).digest("hex")]);
    }else{
      expect(await enqueueProduction(db,user,input)).toBe(true);
      expect(await enqueueProduction(db,user,input)).toBe(false);
    }
    const inspect=async()=>(await db.query<{
      delivery_count:number;charged:number|null;checkpoints:number;versions:number;published:boolean;last_error:string|null;
    }>("SELECT delivery_count,(payload->>'productionAttemptsCharged')::int AS charged,(SELECT COUNT(*)::int FROM audit_events WHERE user_id=$1 AND resource_id=$2::text AND event_type='ARTIFACT_CHECKPOINT') AS checkpoints,(SELECT COUNT(*)::int FROM artifact_versions WHERE user_id=$1 AND artifact_id=$2::uuid) AS versions,published_at IS NOT NULL AS published,last_error FROM outbox WHERE user_id=$1 AND event_type='ARTIFACT_PRODUCE'",[user,id])).rows[0]!;
    const advance=async()=>{await consumeProduction(db,subject);return inspect();};
    const useReceipt=(receiptId:string)=>{id=receiptId;};
    const ready=async()=>db.query("UPDATE outbox SET available_at=clock_timestamp()-interval '1 second' WHERE user_id=$1 AND event_type='ARTIFACT_PRODUCE'",[user]);
    return {db,user,subject,id,value,advance,inspect,ready,messageId,taskRef,prompt,conversation,useReceipt};
  }catch(error){await db.end();throw error;}
}

describe.runIf(enabled)("AION-043 real artifact production consumer",()=>{
  it("completes the same 256-paragraph PDF on the fifth claim, after two interruptions",async()=>{
    const f=await fixture();
    try{
      expect(await f.advance()).toMatchObject({delivery_count:1,charged:0,checkpoints:8,versions:0,published:false});
      let write=0;
      driver.beforeSet=async()=>{if(++write===2)throw Error("fixture interruption after checkpoint");};
      expect(await f.advance()).toMatchObject({delivery_count:2,charged:0,checkpoints:9,published:false});
      driver.beforeSet=undefined;
      await f.ready();
      expect(await f.advance()).toMatchObject({delivery_count:3,charged:0,checkpoints:17,published:false});
      let read=0;
      driver.beforeGet=key=>{if(key.split("/")[3]==="1"&&++read===2)throw Error("fixture interruption after PDF generation");};
      expect(await f.advance()).toMatchObject({delivery_count:4,charged:0,checkpoints:18,versions:0,published:false});
      driver.beforeGet=undefined;
      await f.ready();
      expect(await f.advance()).toMatchObject({delivery_count:5,charged:0,checkpoints:21,versions:1,published:true});
      expect(await f.advance()).toMatchObject({delivery_count:5,checkpoints:21,versions:1,published:true});
      const verified=await readPrivate(f.db,f.user,f.id);
      expect(verified).not.toBeNull();
      expect(verified?.text.match(/Paragrafo de teste \d{3}/g)).toEqual(f.value);
      expect(createHash("sha256").update(verified!.bytes).digest("hex")).toBe(verified?.entry.sha256);
    }finally{await f.db.end();}
  },30_000);

  it("admits a chat PDF by reference and resumes to one file under the same receipt",async()=>{
    const f=await fixture(true);
    try{
      auth.pool=f.db;
      const secret="synthetic-artifact-http-session-secret-123456";
      const origin="https://fixture.invalid";
      for(const [key,value] of Object.entries({APP_ENV:"production",APP_ORIGIN:origin,
        AION_AUTH_DB_ENABLED:"1",OWNER_GOOGLE_SUB:f.subject,GOOGLE_CLIENT_ID:"fixture",GOOGLE_CLIENT_SECRET:"fixture",SESSION_SECRET:secret}))
        vi.stubEnv(key,value);
      const {getRuntime}=await import("../../src/server/http/runtime.js");
      const {default:artifactHandler}=await import("../../netlify/functions/artifacts.js");
      const login=await createSession(getRuntime().sessions,{userId:f.user,now:Date.now(),secureSecret:secret});
      const path="/api/v1/artifacts/chat/"+f.messageId+"/pdf";
      const http=(method:string,pathName=path,useCookie=true,useCsrf=true)=>artifactHandler(new Request(origin+pathName,{method,
        headers:{origin,...(useCookie?{cookie:login.cookie.split(";")[0]!}:{}),
          ...(useCsrf?{"x-csrf-token":issueCsrfToken(secret,login.session.id)}:{})},
      }));
      expect((await http("POST",path,false)).status).toBe(401);
      expect((await http("POST",path,true,false)).status).toBe(403);
      expect(await (await http("GET")).json()).toMatchObject({data:{state:"NEW"}});
      const first=await http("POST");
      expect(first.status).toBe(200);
      const {data}=await first.json() as {data:{id:string;state:string}};
      expect(data).toMatchObject({id:expect.any(String),state:"QUEUED"});
      const id=data.id;
      f.useReceipt(id);
      vi.stubEnv("AION_F07_PRODUCTION_QUEUE_ENABLED","0");
      expect(await (await http("POST")).json()).toMatchObject({data:{id,state:"QUEUED"}});
      vi.stubEnv("AION_F07_PRODUCTION_QUEUE_ENABLED","1");
      const initial=await f.db.query<{aggregate_id:string;event_type:string;payload:unknown}>("SELECT aggregate_id,event_type,payload FROM outbox WHERE user_id=$1",[f.user]);
      expect(initial.rows).toEqual([{aggregate_id:id,event_type:"ARTIFACT_PRODUCE",payload:{chatDocumentV1:{kind:"pdf",source:{
        conversationId:f.conversation,messageId:f.messageId,taskId:f.taskRef,generationId:expect.any(String),version:1,
      }}}}]);
      vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_ENABLED","1");
      vi.stubEnv("AION_HOSTED_CHAT_RECOVERY_ENABLED","1");
      vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_KEY","b".repeat(64));
      vi.stubEnv("AION_F07_PRODUCTION_QUEUE_ENABLED",undefined);
      expect(await f.advance()).toMatchObject({delivery_count:1,checkpoints:8,versions:0});
      let writes=0;
      driver.beforeSet=async()=>{if(++writes===2)throw Error("fixture interruption");};
      expect(await f.advance()).toMatchObject({delivery_count:2,checkpoints:9,versions:0});
      driver.beforeSet=undefined;
      await f.ready();
      expect(await f.advance()).toMatchObject({delivery_count:3,checkpoints:17,versions:0});
      let reads=0;
      driver.beforeGet=key=>{if(key.split("/")[3]==="1"&&++reads===2)throw Error("fixture interruption after rendering");};
      expect(await f.advance()).toMatchObject({delivery_count:4,checkpoints:18,versions:0});
      expect(await (await http("GET")).json()).toMatchObject({data:{id,state:"QUEUED"}});
      driver.beforeGet=undefined;
      await f.ready();
      expect(await f.advance()).toMatchObject({delivery_count:5,checkpoints:21,versions:1,published:true});
      expect(await f.advance()).toMatchObject({delivery_count:5,versions:1});
      expect(await (await http("GET")).json()).toMatchObject({data:{id,state:"READY"}});
      expect(await (await http("GET","/api/v1/artifacts/document-missions")).json()).toMatchObject({
        data:[{id:f.taskRef,seq:1,phase:"COMPLETED",delivery:"READY",checkpoints:21,file:id}],
      });
      const download=await http("GET","/api/v1/artifacts/"+id+"/download");
      expect(download.status).toBe(200);
      expect(download.headers.get("content-type")).toBe("application/pdf");
      const verified=await readPrivate(f.db,f.user,id);
      expect(verified?.text.match(/Paragrafo de teste \d{3}/g)).toEqual(f.value);
      expect(createHash("sha256").update(Buffer.from(await download.arrayBuffer())).digest("hex")).toBe(verified?.entry.sha256);
    }finally{await f.db.end();}
  },30_000);

  it("does not publish a chat file if the source was regenerated between claims",async()=>{
    const f=await fixture(true);
    try{
      const receipt=await chatExport(f.db,f.user,f.messageId,"pdf",true);
      if(!receipt||!("id" in receipt)||!receipt.id)throw Error("MISSING_RECEIPT");
      f.useReceipt(receipt.id);
      vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_ENABLED","1");
      vi.stubEnv("AION_HOSTED_CHAT_RECOVERY_ENABLED","1");
      vi.stubEnv("AION_NATIVE_CHAT_BACKGROUND_KEY","b".repeat(64));
      vi.stubEnv("AION_F07_PRODUCTION_QUEUE_ENABLED",undefined);
      expect(await f.advance()).toMatchObject({delivery_count:1,checkpoints:8,versions:0});
      await f.db.query("INSERT INTO tasks(user_id,kind,title,objective,acceptance,status,conversation_id,source_message_id) VALUES($1,'CHAT','Regenerate','Fixture',$2,'QUEUED',$3,$4)",[f.user,JSON.stringify({revisionOfResponseId:f.messageId}),f.conversation,f.prompt]);
      expect(await f.advance()).toMatchObject({delivery_count:2,checkpoints:8,versions:0,published:false});
      expect(await readPrivate(f.db,f.user,receipt.id)).toBeNull();
    }finally{await f.db.end();}
  },30_000);

  it("caps four no-progress claims even after one productive claim",async()=>{
    const f=await fixture();
    try{
      driver.beforeSet=async()=>{throw Error("fixture failure before next checkpoint");};
      expect(await f.advance()).toMatchObject({delivery_count:1,charged:0,checkpoints:1,published:false});
      for(let failures=1;failures<=4;failures++){
        await f.ready();
        expect(await f.advance()).toMatchObject({delivery_count:failures+1,charged:failures,checkpoints:1,published:false});
      }
      await f.ready();
      expect(await f.advance()).toMatchObject({delivery_count:5,charged:4,checkpoints:1,versions:0,published:false});
    }finally{await f.db.end();}
  });

  it("does not re-open a legacy exhausted row with unverifiable claim history",async()=>{
    const f=await fixture();
    try{
      await f.db.query("UPDATE outbox SET delivery_count=4 WHERE user_id=$1 AND event_type='ARTIFACT_PRODUCE'",[f.user]);
      expect(await f.advance()).toMatchObject({delivery_count:4,charged:null,checkpoints:0,versions:0,published:false});
    }finally{await f.db.end();}
  });

  it("keeps checkpoint and finish fenced when the first lease expires during an immutable Blob write",async()=>{
    const f=await fixture();
    let release=()=>{};
    try{
      let entered=()=>{};
      const reached=new Promise<void>(resolve=>{entered=resolve;});
      const hold=new Promise<void>(resolve=>{release=resolve;});
      driver.beforeSet=async()=>{driver.beforeSet=undefined;entered();await hold;};
      const first=f.advance();
      try{
        await Promise.race([reached,first.then(()=>{throw Error("fixture did not reach the write");})]);
        expect(await f.inspect()).toMatchObject({delivery_count:1,charged:0,checkpoints:1});
        await f.db.query("UPDATE outbox SET claimed_until=clock_timestamp()-interval '1 second' WHERE user_id=$1 AND event_type='ARTIFACT_PRODUCE'",[f.user]);
        expect(await f.advance()).toMatchObject({delivery_count:2,charged:0,checkpoints:9,published:false});
      }finally{release();await first;}
      expect(await f.inspect()).toMatchObject({delivery_count:2,charged:0,checkpoints:9,last_error:"ARTIFACT_PRODUCTION_PENDING"});
      await f.advance();
      expect(await f.advance()).toMatchObject({delivery_count:4,charged:0,checkpoints:21,versions:1,published:true});
    }finally{release();await f.db.end();}
  },30_000);
});
