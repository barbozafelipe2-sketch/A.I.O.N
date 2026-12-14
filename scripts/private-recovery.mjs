// Node 24 operator process only. No public route and no dispatch capability.
import {registerHooks} from "node:module";
import {createHash,randomUUID} from "node:crypto";
import {mkdir,readFile,writeFile,rename} from "node:fs/promises";
import {join,dirname,isAbsolute} from "node:path";
import pg from "pg";
import {getStore} from "@netlify/blobs";
import {z} from "zod";

const hooks=registerHooks({resolve(spec,ctx,next){
  if(spec.startsWith("./")&&spec.endsWith(".js")&&ctx.parentURL?.includes("/src/server/"))
    return next(spec.slice(0,-3)+".ts",ctx);
  return next(spec,ctx);
}});
const {createPrivateBackupCapsule,restorePlanDigest}=await import("../src/server/operations/private-backup-capsule.ts");
const {BlobJournal}=await import("../src/server/journal/blob-journal.ts");
hooks.deregister();

const tables=["projects","conversations","messages","message_segments","memories","memory_sources",
 "artifacts","artifact_versions","operations","operation_attempts","cost_ledger"];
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
  const file=join(root,key);
  await mkdir(dirname(file),{recursive:true,mode:0o700});
  await writeFile(file,data,{flag:"wx",mode:0o600,flush:true});
  check(sha(await readFile(file))===sha(data),"ARCHIVE_READBACK");
}
const capsule=createPrivateBackupCapsule({create,get:key=>readFile(join(root,key))},
 Buffer.from(z.string().regex(/^[a-fA-F0-9]{64}$/).parse(env("KEY_HEX")),"hex"));
function store(siteID,name){
 return getStore({name,siteID,token:env("TOKEN"),consistency:"strong"});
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
  await db.query("LOCK TABLE "+tables.map(t=>"public."+t).join(",")+" IN SHARE MODE NOWAIT");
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
     for(const t of tables)await db.query("CREATE TABLE quarantine."+t+"(id uuid PRIMARY KEY, payload json NOT NULL)");
     for(const kind of ["POSTGRES","BLOBS","JOURNAL"]){
      const keys=[...buffers.keys()].filter(k=>k.startsWith(kind+"/")).sort();
      for(const [ref,data] of unpack(Buffer.concat(keys.map(k=>buffers.get(k))))){
       if(kind==="POSTGRES"){
        check(tables.includes(ref)&&decode(data).user_id===plan.ownerId,"FOREIGN_ROW");
        const id=uuid.parse(decode(data).id);
        await db.query("INSERT INTO quarantine."+ref+" VALUES($1,$2::json)",[id,data.toString("utf8")]);
        const {rows:[saved]}=await db.query("SELECT payload::text AS value FROM quarantine."+ref+" WHERE id=$1",[id]);
        check(sha(saved.value)===sha(data),"ROW_MISMATCH");
       }else{
        const target=stores[kind];
        check((await target.set(ref,binary(data),{onlyIfNew:true})).modified,"STORE_CONFLICT");
        copied.push([target,ref]);
        const actual=await target.get(ref,{type:"arrayBuffer"});
        check(actual&&sha(Buffer.from(actual))===sha(data),"STORE_MISMATCH");
        await db.query("INSERT INTO quarantine.inventory VALUES($1,$2,$3)",[kind,ref,sha(data)]);
       }
      }
     }
     const journal=await new BlobJournal(stores.JOURNAL).listSince(0);
     for(const entry of journal){
      const found=await db.query("SELECT 1 FROM quarantine.operations WHERE id=$1",[entry.operationId]);
      check(found.rowCount===1,"UNKNOWN_OPERATION");
     }
     await db.query("CREATE TABLE quarantine.receipt(plan_hash text PRIMARY KEY, dispatch_enabled boolean CHECK(dispatch_enabled=false))");
     await db.query("INSERT INTO quarantine.receipt VALUES($1,false)",[digest]);
     committing=true;
     await db.query("COMMIT");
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
 const [mode,path,approval]=process.argv.slice(2);
 if(mode==="capture")return capture();
 const plan=z.object({ownerId:uuid,sourceId:uuid,targetId:uuid,snapshotId:uuid,
  cutoffMs:z.number().int(),capsuleSha256:z.string(),expiresMs:z.number().int()}).parse(decode(await readFile(path)));
 const digest=restorePlanDigest(plan);
 check(plan.expiresMs>Date.now()&&plan.expiresMs<=Date.now()+3600000,"PLAN_WINDOW");
 if(mode==="plan")return {plan,digest};
 check(mode==="restore"&&approval===digest&&env("ISOLATED_SITE")===plan.targetId,"ISOLATION_REQUIRED");
 return restore(plan,digest);
}
main().then(r=>console.log(JSON.stringify(r))).catch(e=>{
 const reason=/^[A-Z_]{3,80}$/.test(e.message)?e.message:"RECOVERY_FAILED";
 console.error(reason);process.exitCode=1;
});
