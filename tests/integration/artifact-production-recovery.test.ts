import {createHash,randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {afterEach,describe,expect,it,vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {GOOGLE_ISSUER} from "../../src/server/auth/oidc.js";
import {PostgresControls} from "../../src/server/budget/postgres-controls.js";
import {enqueueProduction,consumeProduction} from "../../src/server/artifacts/production-queue.js";
import {readPrivate} from "../../src/server/artifacts/delivery.js";

const driver=vi.hoisted(()=>({
  blobs:new Map<string,ArrayBuffer>(),
  beforeSet:undefined as undefined|((key:string)=>Promise<void>),
  beforeGet:undefined as undefined|((key:string)=>void),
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

async function fixture(){
  const db=new Pg({connectionString:dbUrl});
  const user=randomUUID(),subject=randomUUID(),taskRef=randomUUID(),id=randomUUID();
  try{
    vi.stubEnv("AION_F07_ARTIFACTS_ENABLED","1");
    vi.stubEnv("AION_F07_PRODUCTION_QUEUE_ENABLED","1");
    vi.stubEnv("AION_ROUTINE_SWEEP_ENABLED","1");
    await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,$2,$3,'Isolated artifact','ACTIVE')",[user,GOOGLE_ISSUER,subject]);
    await db.query("INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,status) VALUES($1,$2,'CHAT','Fixture','Fixture','{}','COMPLETED')",[taskRef,user]);
    await new PostgresControls(db,{dailyLimitMicrousd:1000,monthlyLimitMicrousd:1000,missionLimitMicrousd:1000})
      .setDispatch({userId:user,enabled:true,requestId:randomUUID(),reason:"isolated",enablePermitted:true});
    const value=Array.from({length:256},(_,i)=>"Paragrafo de teste "+String(i+1).padStart(3,"0"));
    const input={id,taskRef,kind:"pdf",source:"generate",name:"fixture.pdf",value};
    expect(await enqueueProduction(db,user,input)).toBe(true);
    expect(await enqueueProduction(db,user,input)).toBe(false);
    const inspect=async()=>(await db.query<{
      delivery_count:number;charged:number|null;checkpoints:number;versions:number;published:boolean;last_error:string|null;
    }>("SELECT delivery_count,(payload->>'productionAttemptsCharged')::int AS charged,(SELECT COUNT(*)::int FROM audit_events WHERE user_id=$1 AND resource_id=$2::text AND event_type='ARTIFACT_CHECKPOINT') AS checkpoints,(SELECT COUNT(*)::int FROM artifact_versions WHERE user_id=$1 AND artifact_id=$2::uuid) AS versions,published_at IS NOT NULL AS published,last_error FROM outbox WHERE user_id=$1 AND event_type='ARTIFACT_PRODUCE'",[user,id])).rows[0]!;
    const advance=async()=>{await consumeProduction(db,subject);return inspect();};
    const ready=async()=>db.query("UPDATE outbox SET available_at=clock_timestamp()-interval '1 second' WHERE user_id=$1 AND event_type='ARTIFACT_PRODUCE'",[user]);
    return {db,user,subject,id,value,advance,inspect,ready};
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
