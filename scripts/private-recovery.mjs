// Node 24 operator process only. No public route and no dispatch capability.
import {registerHooks} from "node:module";
import {createHash,randomUUID} from "node:crypto";
import {mkdir,writeFile,rename} from "node:fs/promises";
import {readBoundedEvidenceBytes,readBoundedEvidenceJson} from "./read-bounded-evidence.mjs";
import {join,dirname,isAbsolute} from "node:path";
import pg from "pg";
import {getStore} from "@netlify/blobs";
import {z} from "zod";

const hooks=registerHooks({resolve(spec,ctx,next){
  if(spec.startsWith("./")&&spec.endsWith(".js")&&ctx.parentURL?.includes("/src/server/"))
    return next(spec.slice(0,-3)+".ts",ctx);
  return next(spec,ctx);
}});
const {quarantinePendingReviewSql,issueQuarantineReceipt}=await import("../src/server/operations/quarantine-pending-review.ts");
const {ARCHIVE_ENVELOPE_MAX_BYTES,createPrivateBackupCapsule,restorePlanDigest}=await import("../src/server/operations/private-backup-capsule.ts");
const {BlobJournal}=await import("../src/server/journal/blob-journal.ts");
const {netlifyMemoryRevocations,replayQuarantineMemoryRevocations,verifyQuarantineRevocations}=await import("../src/server/memory/revocation-journal.ts");
hooks.deregister();

const tables=["projects","conversations","messages","message_segments","memories","memory_sources",
 "artifacts","artifact_versions","operations","operation_attempts","cost_ledger",
 "tasks","plan_versions","steps","task_events","checkpoints","budget_reservations","budget_buckets","context_summaries","project_context_links","commitments",
 "routines","routine_versions","occurrences","uploads","upload_parts","approvals"];
const edges=["step_dependencies","routine_condition_states","reservation_buckets","approval_dispatches"];
const relations=[...tables,...edges];
const types={uuid:"uuid",text:"text",varchar:"text",int4:"integer",int8:"bigint",int2:"smallint",
 bool:"boolean",timestamptz:"timestamptz",timestamp:"timestamp",jsonb:"jsonb",json:"json",numeric:"numeric",date:"date",float8:"float8"};
function columns(schema,table){
 check(Array.isArray(schema[table])&&schema[table].length,"SCHEMA_REQUIRED");
 return schema[table].map(({name,type})=>{
  check(/^[a-z_][a-z0-9_]*$/.test(name)&&Object.hasOwn(types,type),"UNSUPPORTED_COLUMN");
  return '"'+name+'" '+types[type];
 }).join(",");
}
const uuid=z.string().uuid().toLowerCase();
const sha=x=>createHash("sha256").update(x).digest("hex");
const env=k=>z.string().min(1).parse(process.env["AION_DR_"+k]);
const check=(v,reason)=>{if(!v)throw Error(reason)};
const limit=16*1024*1024;
const encode=x=>Buffer.from(JSON.stringify(x));
const decode=x=>JSON.parse(x.toString("utf8"));
const binary=x=>x.buffer.slice(x.byteOffset,x.byteOffset+x.byteLength);
const root=env("ARCHIVE");
check(isAbsolute(root),"ABSOLUTE_ARCHIVE_REQUIRED");
async function create(key,data){
  check(data.byteLength<=ARCHIVE_ENVELOPE_MAX_BYTES,"ARCHIVE_TOO_LARGE");
  const file=join(root,key);
  await mkdir(dirname(file),{recursive:true,mode:0o700});
  await writeFile(file,data,{flag:"wx",mode:0o600,flush:true});
  check(sha(await readBoundedEvidenceBytes(file,ARCHIVE_ENVELOPE_MAX_BYTES))===sha(data),"ARCHIVE_READBACK");
}
// Hosted captures are read-only from the operator's independently scoped
// archive credential. Local filesystem remains the permit/spent authority.
const hostedArchiveId=process.env.AION_DR_ARCHIVE_SITE_ID?uuid.parse(process.env.AION_DR_ARCHIVE_SITE_ID):null;
const hostedArchive=hostedArchiveId?getStore({name:"aion-private-backup-capsules-v1",siteID:hostedArchiveId,
 token:env("ARCHIVE_TOKEN"),consistency:"strong"}):null;
const capsule=createPrivateBackupCapsule({create:async(key,data)=>{
 check(!hostedArchive,"HOSTED_ARCHIVE_READ_ONLY");return create(key,data);
},get:async key=>{
 if(!hostedArchive)return readBoundedEvidenceBytes(join(root,key),ARCHIVE_ENVELOPE_MAX_BYTES);
 const raw=await hostedArchive.get(key,{type:"arrayBuffer",consistency:"strong"});
 if(!raw)return null;
 check(raw.byteLength<=ARCHIVE_ENVELOPE_MAX_BYTES,"ARCHIVE_TOO_LARGE");
 return Buffer.from(raw);
}},Buffer.from(z.string().regex(/^[a-fA-F0-9]{64}$/).parse(env("KEY_HEX")),"hex"));
// The provider returns only one page by default. DR must not seal a partial
// object listing (or replay only part of the independent revocation tail).
// Keep this full enumeration scoped to the bounded operator run, not live handlers.
async function listRecoveryBlobs(source,{prefix}={}){
 const blobs=[],seen=new Set();
 let listedBytes=0;
 for await(const page of source.list({...(prefix===undefined?{}:{prefix}),paginate:true})){
  check(Array.isArray(page?.blobs),"DR_BLOB_LIST_INVALID");
  for(const blob of page.blobs){
   const key=blob?.key;
   check(typeof key==="string"&&key.length>0&&(prefix===undefined||key.startsWith(prefix)),"DR_BLOB_LIST_INVALID");
   check(!seen.has(key),"DR_BLOB_LIST_DUPLICATE");
   listedBytes+=Buffer.byteLength(key,"utf8")+64;
   check(listedBytes<=limit,"CAPSULE_TOO_LARGE");
   seen.add(key);
   blobs.push(blob);
  }
 }
 return {blobs};
}
function store(siteID,name,token=env("TOKEN")){
 const source=getStore({name,siteID,token,consistency:"strong"});
 return {get:source.get.bind(source),set:source.set.bind(source),delete:source.delete.bind(source),
  list:options=>listRecoveryBlobs(source,options)};
}
async function connect(){
 const url=new URL(env("DATABASE_URL"));
 check(["postgresql:","postgres:"].includes(url.protocol)&&!url.search&&!url.hash,"INVALID_DB_URL");
 const db=new pg.Client({connectionString:url.href,ssl:{rejectUnauthorized:true},connectionTimeoutMillis:12000,statement_timeout:30000});
 db.on("error",()=>{console.error("DATABASE_DISCONNECTED");process.exitCode=1});
 await db.connect();
 return db;
}
async function snapshot(db,owner,site){
 const out={POSTGRES:[],BLOBS:[],JOURNAL:[]},ops=new Set();
 let size=0;
 function add(group,key,data){
  const header=encode([key,data.length]);
  size+=header.length+1+data.length;
  check(size<=limit,"CAPSULE_TOO_LARGE");
  out[group].push(header,Buffer.from("\n"),data);
 }
 const schema={};
 for(const table of relations){
  const {rows}=await db.query("SELECT column_name AS name,udt_name AS type FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",[table]);
  schema[table]=rows;
  columns(schema,table);
 }
 add("POSTGRES","schema",encode(schema));
 for(const table of edges){
  const filter=table==="reservation_buckets"?"EXISTS(SELECT 1 FROM public.budget_reservations b WHERE b.id=t.reservation_id AND b.user_id=$1)":
   table==="approval_dispatches"?"EXISTS(SELECT 1 FROM public.approvals a WHERE a.id=t.approval_id AND a.user_id=$1)":"t.user_id=$1";
  const {rows}=await db.query("SELECT row_to_json(t)::text AS body FROM public."+table+" t WHERE "+filter+" ORDER BY 1",[owner]);
  for(const row of rows)add("POSTGRES",table,Buffer.from(row.body));
 }
 for(const table of tables){
  let after=null;
  for(;;){
   const {rows}=await db.query("SELECT id,row_to_json(t)::text AS body FROM public."+table+
    " t WHERE user_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT 32",[owner,after]);
   for(const row of rows){
    after=row.id;
    if(table==="operations")ops.add(row.id);
    add("POSTGRES",table,Buffer.from(row.body));
   }
   if(rows.length<32)break;
  }
 }
 const files=store(site,"aion-private-objects-v1");
 const prefix="v1/"+owner+"/";
 const {blobs}=await files.list({prefix});
 for(const {key} of blobs.sort((a,b)=>a.key.localeCompare(b.key))){
  check(key.startsWith(prefix),"FOREIGN_BLOB");
  const raw=await files.get(key,{type:"arrayBuffer"});
  check(raw&&sha(Buffer.from(raw))===key.split("/").at(-1),"BLOB_INTEGRITY");
  add("BLOBS",key,Buffer.from(raw));
 }
 const journal=new BlobJournal(store(site,"aion-operation-journal-v1"));
 for(const entry of await journal.listSince(0)){
  check(ops.has(entry.operationId),"UNMAPPED_JOURNAL_OPERATION");
  add("JOURNAL","v1/"+sha(entry.eventKey),encode(entry));
 }
 return Object.fromEntries(Object.entries(out).map(([k,v])=>[k,Buffer.concat(v)]));
}
async function capture(){
 check(env("FREEZE")==="WRITERS_DRAINED","FREEZE_REQUIRED");
 const ownerId=uuid.parse(env("OWNER")),sourceId=uuid.parse(env("SITE"));
 const db=await connect();
 try{
  await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  await db.query("SET LOCAL idle_in_transaction_session_timeout='90s'");
  await db.query("SET LOCAL lock_timeout='3s'");
  await db.query("LOCK TABLE "+relations.map(t=>"public."+t).join(",")+" IN SHARE MODE NOWAIT");
  check((await db.query("SELECT id FROM public.users WHERE id=$1 AND status='ACTIVE'",[ownerId])).rowCount===1,"INVALID_OWNER");
  const first=await snapshot(db,ownerId,sourceId);
  const scope={ownerId,sourceId,snapshotId:randomUUID(),cutoffMs:Date.now()};
  const second=await snapshot(db,ownerId,sourceId);
  await db.query("SELECT 1");
  for(const k of Object.keys(first))check(first[k].equals(second[k]),"CHANGED_SOURCE");
  await db.query("ROLLBACK");
  const result=await capsule.capture(scope,{async *readApproved(){
   for(const [store,data] of Object.entries(first)){
    for(let i=0;i<Math.max(1,data.length);i+=1048576)
      yield {store,ref:"block_"+String(i/1048576).padStart(4,"0"),bytes:data.subarray(i,i+1048576)};
   }
  }});
  return {...scope,...result};
 }finally{await db.end()}
}
function* unpack(data){
 let pos=0;
 while(pos<data.length){
  const e=data.indexOf(10,pos);
  check(e>=pos,"BAD_FRAME");
  const [key,n]=z.tuple([z.string(),z.number().int().nonnegative()]).parse(decode(data.subarray(pos,e)));
  pos=e+1;
  check(pos+n<=data.length,"SHORT_FRAME");
  yield [key,data.subarray(pos,pos+n)];
  pos+=n;
 }
}

async function restore(plan,digest){
 // Independent source-site revocations must remain stable throughout the
 // restore; operator attests writers drained before reading its tail.
 check(env("FREEZE")==="WRITERS_DRAINED","REVOCATION_SOURCE_FREEZE_REQUIRED");
 check(!hostedArchiveId||hostedArchiveId!==plan.sourceId&&hostedArchiveId!==plan.targetId,"ARCHIVE_NOT_ISOLATED");
 const revocations=netlifyMemoryRevocations(store(plan.sourceId,"aion-memory-revocations-v1",env("SOURCE_READ_TOKEN")));
 const db=await connect();
 const copied=[];
 const stores={BLOBS:store(plan.targetId,"aion-dr-files-"+plan.snapshotId),
  JOURNAL:store(plan.targetId,"aion-dr-journal-"+plan.snapshotId)};
 const buffers=new Map();
 let committing=false;
 try{
  return await capsule.restore(plan,{async consume(owner,hash,now){
   check(owner===plan.ownerId&&hash===digest&&now<plan.expiresMs,"PLAN_MISMATCH");
   const permit=join(root,"permits",digest);
   await rename(permit,permit+".consuming-"+randomUUID());
   await create("spent/"+digest,encode({now}));
   return true;
  }},{async beginEmptyQuarantine(){
   await db.query("BEGIN");
   const expected="aion_dr_"+plan.targetId.replaceAll("-","");
   const {rows:[row]}=await db.query("SELECT current_database() AS name, pg_try_advisory_xact_lock(970112) AS locked");
   check(row.locked&&row.name===expected,"ISOLATED_DATABASE_REQUIRED");
   const occupied=await db.query("SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','m','f') LIMIT 1");
   check(!occupied.rowCount,"DATABASE_NOT_EMPTY");
   for(const s of Object.values(stores))check(!(await s.list()).blobs.length,"STORE_NOT_EMPTY");
   return {
    async put({store,ref,bytes}){buffers.set(store+"/"+ref,Buffer.from(bytes))},
    async read(store,ref){return buffers.get(store+"/"+ref)},
    async commitQuarantined(){
     await db.query("CREATE SCHEMA quarantine");
     await db.query("REVOKE ALL ON SCHEMA quarantine FROM PUBLIC");
     await db.query("CREATE TABLE quarantine.inventory(kind text, ref text, checksum text, PRIMARY KEY(kind,ref))");
     await db.query("CREATE SCHEMA recovered");
     await db.query("REVOKE ALL ON SCHEMA recovered FROM PUBLIC");
     let schema;
     const expected=new Map();
     for(const t of relations)await db.query("CREATE TABLE quarantine."+t+"(id text PRIMARY KEY, payload json NOT NULL)");
     for(const kind of ["POSTGRES","BLOBS","JOURNAL"]){
      const keys=[...buffers.keys()].filter(k=>k.startsWith(kind+"/")).sort();
      for(const [ref,data] of unpack(Buffer.concat(keys.map(k=>buffers.get(k))))){
       if(kind==="POSTGRES"){
        if(ref==="schema"){
         check(!schema,"DUPLICATE_SCHEMA");
         schema=decode(data);
         for(const t of relations)await db.query("CREATE TABLE recovered."+t+"("+columns(schema,t)+")");
         continue;
        }
        check(schema&&relations.includes(ref),"UNKNOWN_RELATION");
        if(!["approval_dispatches","reservation_buckets"].includes(ref))check(decode(data).user_id===plan.ownerId,"FOREIGN_ROW");
        const id=edges.includes(ref)?sha(data):uuid.parse(decode(data).id);
        expected.set(ref+"/"+id,sha(data));
        await db.query("INSERT INTO quarantine."+ref+" VALUES($1,$2::json)",[id,data.toString("utf8")]);
        const {rows:[saved]}=await db.query("SELECT payload::text AS value FROM quarantine."+ref+" WHERE id=$1",[id]);
        check(sha(saved.value)===sha(data),"ROW_MISMATCH");
       }else{
        expected.set(kind+"/"+ref,sha(data));
        const target=stores[kind];
        check((await target.set(ref,binary(data),{onlyIfNew:true})).modified,"STORE_CONFLICT");
        copied.push([target,ref]);
        const actual=await target.get(ref,{type:"arrayBuffer"});
        check(actual&&sha(Buffer.from(actual))===sha(data),"STORE_MISMATCH");
        await db.query("INSERT INTO quarantine.inventory VALUES($1,$2,$3)",[kind,ref,sha(data)]);
       }
      }
     }
     check(schema,"NEW_CAPTURE_REQUIRED");
     for(const t of relations){
      await db.query("INSERT INTO recovered."+t+" SELECT (json_populate_record(NULL::recovered."+t+",payload)).* FROM quarantine."+t);
     }
     await db.query("UPDATE recovered.routines SET enabled=false");
     await db.query("UPDATE recovered.tasks SET lease_owner=NULL,lease_until=NULL,status='BLOCKED' WHERE status NOT IN ('COMPLETED','CANCELLED','FAILED')");
     await db.query("UPDATE recovered.steps SET lease_owner=NULL,lease_until=NULL,status='BLOCKED' WHERE status NOT IN ('COMPLETED','CANCELLED','FAILED')");
     await db.query("UPDATE recovered.approvals SET status='REVOKED' WHERE status IN ('PENDING','APPROVED')");
     await db.query(quarantinePendingReviewSql);
     const journal=await new BlobJournal(stores.JOURNAL).listSince(0);
     for(const entry of journal){
      const found=await db.query("SELECT 1 FROM quarantine.operations WHERE id=$1",[entry.operationId]);
      check(found.rowCount===1,"UNKNOWN_OPERATION");
     }
     const memoryReplay=await replayQuarantineMemoryRevocations(db,plan.ownerId,revocations);
     await db.query("CREATE TABLE quarantine.memory_revocations(count integer NOT NULL,sha256 text NOT NULL)");
     await db.query("INSERT INTO quarantine.memory_revocations VALUES($1,$2)",[memoryReplay.count,memoryReplay.sha256]);
     await db.query("CREATE TABLE quarantine.receipt(plan_hash text PRIMARY KEY, dispatch_enabled boolean CHECK(dispatch_enabled=false))");
     await db.query("INSERT INTO quarantine.receipt VALUES($1,false)",[digest]);
     const projected=new Map();
     async function fingerprint(t){
      const {rows}=await db.query("SELECT row_to_json(r)::text AS body FROM recovered."+t+" r ORDER BY 1");
      return sha(encode(rows));
     }
     for(const t of relations)projected.set(t,await fingerprint(t));
     committing=true;
     await db.query("COMMIT");
     const inspect=(key,data)=>{
       check(expected.get(key)===sha(data),"POST_COMMIT_MISMATCH");
       expected.delete(key);
     };
     for(const t of relations){
      check(projected.get(t)===await fingerprint(t),"PROJECTION_MISMATCH");
      const {rows}=await db.query("SELECT id,payload::text AS body FROM quarantine."+t);
      for(const row of rows)inspect(t+"/"+row.id,row.body);
     }
     const inventory=await db.query("SELECT kind,ref,checksum FROM quarantine.inventory");
     const remote=new Map(inventory.rows.map(r=>[r.kind+"/"+r.ref,r.checksum]));
     for(const [kind,target] of Object.entries(stores)){
      for(const {key} of (await target.list()).blobs){
       const path=kind+"/"+key;
       check(remote.has(path)&&remote.get(path)===expected.get(path),"INVENTORY_CONFLICT");
       inspect(path,Buffer.from(await target.get(key,{type:"arrayBuffer"})));
       remote.delete(path);
      }
     }
     check(!remote.size&&!expected.size,"INCOMPLETE_RESTORE");
     await verifyQuarantineRevocations(db,plan.ownerId,revocations,memoryReplay);
     await issueQuarantineReceipt(db,digest);
    },
    async abort(){
     // A lost COMMIT response is ambiguous. Preserve evidence until inspected.
     if(committing)throw Error("CHECK_QUARANTINE_RECEIPT");
     await db.query("ROLLBACK");
     for(const [target,key] of copied.reverse())await target.delete(key);
    }
   };
  }});
 }finally{await db.end()}
}
async function main(){
 const [mode,path,approval,...extra]=process.argv.slice(2);
 check(!extra.length,"RECOVERY_USAGE");
 if(mode==="capture"){check(!hostedArchive,"HOSTED_ARCHIVE_READ_ONLY");return capture();}
 if(mode==="verify-capsule"){
  check(path&&!approval,"RECOVERY_USAGE");
  const anchor=z.object({ownerId:uuid,sourceId:uuid,snapshotId:uuid,cutoffMs:z.number().int().nonnegative().safe(),
    capsuleSha256:z.string().regex(/^[a-f0-9]{64}$/),totalBytes:z.number().int().nonnegative().safe().optional(),
    chunkCount:z.number().int().positive().safe().optional()}).strict().parse(await readBoundedEvidenceJson(path,32_768));
  check(!hostedArchiveId||hostedArchiveId!==anchor.sourceId,"ARCHIVE_NOT_ISOLATED");
  const result=await capsule.inspect(anchor,anchor.capsuleSha256);
  check((anchor.totalBytes===undefined||anchor.totalBytes===result.totalBytes)&&
    (anchor.chunkCount===undefined||anchor.chunkCount===result.chunkCount),"RESTORE_ANCHOR_MISMATCH");
  return {...result,dispatchEnabled:false};
 }
 if(mode==="verify-chain"){
  check(path&&!approval,"RECOVERY_USAGE");
  const anchor=z.object({ownerId:uuid,sourceId:uuid,snapshotId:uuid,
   cutoffMs:z.number().int().nonnegative().safe(),chainSha256:z.string().regex(/^[0-9a-f]{64}$/),
   totalBytes:z.number().int().nonnegative().safe().optional(),
   chunkCount:z.number().int().nonnegative().safe().optional(),
   segmentCount:z.number().int().positive().safe().optional()}).strict().parse(await readBoundedEvidenceJson(path,32_768));
  const result=await capsule.inspectChain(anchor,anchor.chainSha256);
  check((anchor.totalBytes===undefined||anchor.totalBytes===result.totalBytes)&&
   (anchor.chunkCount===undefined||anchor.chunkCount===result.chunkCount)&&
   (anchor.segmentCount===undefined||anchor.segmentCount===result.segmentCount),"RESTORE_ANCHOR_MISMATCH");
  return {...result,status:"LOCAL_CHAIN_INTEGRITY_VERIFIED",dispatchEnabled:false};
 }
 const plan=z.object({ownerId:uuid,sourceId:uuid,targetId:uuid,snapshotId:uuid,
  cutoffMs:z.number().int(),capsuleSha256:z.string(),expiresMs:z.number().int()}).parse(await readBoundedEvidenceJson(path,32_768));
 const digest=restorePlanDigest(plan);
 check(plan.expiresMs>Date.now()&&plan.expiresMs<=Date.now()+3600000,"PLAN_WINDOW");
 if(mode==="plan")return {plan,digest};
 if(mode==="verify")return capsule.inspect(plan,plan.capsuleSha256);
 check(mode==="restore"&&approval===digest&&env("ISOLATED_SITE")===plan.targetId,"ISOLATION_REQUIRED");
 return restore(plan,digest);
}
main().then(r=>console.log(JSON.stringify(r))).catch(e=>{
 const reason=/^[A-Z_]{3,80}$/.test(e.message)?e.message:"RECOVERY_FAILED";
 console.error(reason);process.exitCode=1;
});
