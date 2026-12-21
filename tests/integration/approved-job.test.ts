import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {it,expect,vi} from "vitest";
import type {Runtime} from "../../src/server/http/runtime.js";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {approvedJob} from "../../src/server/artifacts/approved-job.js";

const url=process.env.DATABASE_URL;
const enabled=process.env.AION_AUTH_DB_TEST==="1";
if(enabled&&url!=="postgres://postgres:ci-password@localhost:5432/aion_ci")throw Error("DISPOSABLE_DB_REQUIRED");
const png=vi.hoisted(()=>Uint8Array.from(Buffer.from(
 "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=","base64")));
const calls=vi.hoisted(()=>vi.fn(async()=>({kind:"image",bytes:png})));
vi.mock("../../src/server/artifacts/capability-dispatch.js",()=>({dispatchCapabilityJob:calls}));
vi.mock("@netlify/blobs",()=>{const entries=new Map();return {getStore:({name}:{name:string})=>({
 get:async(k:string)=>entries.get(name+k)??null,
 set:async(k:string,v:unknown)=>{if(entries.has(name+k))return {modified:false};entries.set(name+k,v);return {modified:true}}
})}});
it.runIf(enabled)("binds approval, charges one concurrent image request and restores its bytes without another effect",async()=>{
 const {Pool}=createRequire(import.meta.url)("pg");
 const db:AuthPool&{end():Promise<void>}=new Pool({connectionString:url});
 const owner=randomUUID(),session=randomUUID(),operation=randomUUID();
 try{
  await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Fixture','ACTIVE')",[owner,owner]);
  await db.query("INSERT INTO system_controls(user_id,dispatch_enabled,control_epoch,changed_by) VALUES($1,true,1,'fixture')",[owner]);
  await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at,last_seen_at) VALUES($1,$2,$3,now()+interval '1 hour',now())",[session,owner,randomUUID()]);
  vi.stubEnv("AION_IMAGE_HOMOLOGATED","1");
  // Quote validation requires a paired Gateway configuration even when image dispatch is mocked.
  vi.stubEnv("NETLIFY_AI_GATEWAY_URL","https://gateway.example.test");
  vi.stubEnv("NETLIFY_AI_GATEWAY_KEY","synthetic-fixture-key");
  vi.stubEnv("OPENAI_BASE_URL",undefined);
  vi.stubEnv("AION_HOMOLOGATED_GATEWAY_URL",undefined);
  vi.stubEnv("AION_FIXED_IMAGE_MICROUSD","70");
  const rt={authPool:db,config:{sessionSecret:randomUUID(),modelImageId:"fixture",budget:{dailyLimitMicrousd:100,monthlyLimitMicrousd:100,missionLimitMicrousd:100}}} as unknown as Runtime;
  const invoke=(input:unknown)=>approvedJob(rt,owner,session,input,new AbortController().signal);
  const job={owner,operation,kind:"image",slot:"fixture",prompt:"Synthetic",ceiling:0,deadline:Date.now()+60000};
  const quote=await invoke({action:"quote",job});
  if(quote.kind!=="quote")throw Error("MISSING_QUOTE");
  const request={...quote.value,action:"confirm",approve:true};
  await expect(invoke({...request,job:{...request.job,prompt:"changed"}})).rejects.toThrow("CAPABILITY_DENIED");
  const results=await Promise.allSettled([invoke(request),invoke(request)]);
  const success=results.filter(r=>r.status==="fulfilled");
  if(!success.length)throw (results[0] as PromiseRejectedResult).reason;
  expect(success).toHaveLength(1);
  expect(await invoke({action:"recover",operation})).toMatchObject({kind:"image",bytes:png});
  expect((await db.query(`SELECT a.status, v.mime_type FROM artifacts a
    JOIN artifact_versions v ON v.user_id=a.user_id AND v.artifact_id=a.id AND v.id=a.current_version_id
    WHERE a.user_id=$1 AND a.id=$2`,[owner,operation])).rows).toEqual([{status:"READY",mime_type:"image/png"}]);
  expect((await db.query("SELECT amount_microusd::int AS cost FROM cost_ledger WHERE operation_id=$1",[operation])).rows).toEqual([{cost:70}]);
  const second=await invoke({action:"quote",job:{...job,operation:randomUUID()}});
  if(second.kind!=="quote")throw Error("MISSING_QUOTE");
  await expect(invoke({...second.value,action:"confirm",approve:true})).rejects.toThrow("INSUFFICIENT_BUDGET");
  expect(calls).toHaveBeenCalledTimes(1);
  vi.stubEnv("AION_DRIVE_DELIVERY_HOMOLOGATED","1");
  vi.stubEnv("AION_DRIVE_ZERO_COST","1");
  vi.stubEnv("AION_DRIVE_FOLDER_ID","fixtureFolder");
  const drive=await invoke({action:"quote",job:{kind:"drive",owner,operation:randomUUID(),folder:"fixtureFolder",
    artifactId:randomUUID(),sha256:"a".repeat(64),deadline:Date.now()+60000,ceiling:0}});
  if(drive.kind!=="quote")throw Error("MISSING_DRIVE_QUOTE");
  const confirm={...drive.value,action:"confirm",approve:true};
  await expect(approvedJob(rt,owner,randomUUID(),confirm,new AbortController().signal)).rejects.toThrow("CAPABILITY_DENIED");
  await expect(invoke({...confirm,job:{...confirm.job,artifactId:randomUUID()}})).rejects.toThrow("CAPABILITY_DENIED");
  expect(calls).toHaveBeenCalledTimes(1);
 }finally{vi.unstubAllEnvs();await db.end()}
});
