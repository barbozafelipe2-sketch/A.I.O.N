import {createHash,createHmac,randomUUID,timingSafeEqual} from "node:crypto";
import {getStore} from "@netlify/blobs";
import {z} from "zod";
import type {AuthClient,AuthPool} from "../auth/identity.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";
import {BlobJournal} from "../journal/blob-journal.js";
import {ARCHIVE_ENVELOPE_MAX_BYTES,createPrivateBackupCapsule,type PrivateArchive} from "./private-backup-capsule.js";

type Env=Record<string,string|undefined>;
const uuid=z.string().uuid().toLowerCase(),digest=z.string().regex(/^[a-f0-9]{64}$/);
const limit=16*1024*1024,chunk=1024*1024;
const sha=(x:Uint8Array|string)=>createHash("sha256").update(x).digest("hex");
const anchorSchema=z.object({ownerId:uuid,sourceId:uuid,snapshotId:uuid,cutoffMs:z.number().int().nonnegative().safe(),
  capsuleSha256:digest,totalBytes:z.number().int().nonnegative().max(limit),chunkCount:z.number().int().positive().max(128)}).strict();
type Anchor=z.infer<typeof anchorSchema>;
const signed=z.object({anchor:anchorSchema,proof:digest}).strict();
// Keep identical to the existing quarantine operator's export allowlist.
const tables=["projects","conversations","messages","message_segments","memories","memory_sources",
  "artifacts","artifact_versions","operations","operation_attempts","cost_ledger","tasks","plan_versions",
  "steps","task_events","checkpoints","budget_reservations","budget_buckets","context_summaries","project_context_links",
  "commitments","routines","routine_versions","occurrences","uploads","upload_parts","approvals"] as const;
const edges=["step_dependencies","routine_condition_states","reservation_buckets","approval_dispatches"] as const;
const relations=[...tables,...edges];
const supported=new Set(["uuid","text","varchar","int4","int8","int2","bool","timestamptz","timestamp","jsonb","json","numeric","date","float8"]);
const day=(now:number)=>new Date(now).toISOString().slice(0,10);
export function hostedPrivateBackupConfig(env:Env=process.env){
  if(env.APP_ENV!=="production"||env.AION_BACKUP_SNAPSHOT_ENABLED==="0"||env.AION_PRIVATE_BACKUP_ENABLED==="0")return null;
  const source=uuid.safeParse(env.SITE_ID),archive=uuid.safeParse(env.AION_DR_ARCHIVE_SITE_ID);
  if(!source.success||!archive.success||source.data===archive.data||!env.AION_DR_ARCHIVE_TOKEN?.trim()||
    !/^[a-fA-F0-9]{64}$/.test(env.AION_DR_KEY_HEX??""))return null;
  return {sourceId:source.data,archiveSiteId:archive.data,token:env.AION_DR_ARCHIVE_TOKEN,key:Buffer.from(env.AION_DR_KEY_HEX!,"hex")};
}
type Config=NonNullable<ReturnType<typeof hostedPrivateBackupConfig>>;
function compose(config:Config){
  const archiveStore=getStore({name:"aion-private-backup-capsules-v1",siteID:config.archiveSiteId,token:config.token,consistency:"strong"});
  const anchors=getStore({name:"aion-private-backup-anchors-v1",siteID:config.archiveSiteId,token:config.token,consistency:"strong"});
  const archive:PrivateArchive={
    async create(key,bytes){
      if(bytes.byteLength>ARCHIVE_ENVELOPE_MAX_BYTES)throw Error("BACKUP_ARCHIVE_LIMIT");
      const copy=Uint8Array.from(bytes);
      if(!(await archiveStore.set(key,copy.buffer,{onlyIfNew:true})).modified)throw Error("BACKUP_ARCHIVE_CONFLICT");
      const read=await archiveStore.get(key,{type:"arrayBuffer",consistency:"strong"});
      if(!read||sha(new Uint8Array(read))!==sha(copy))throw Error("BACKUP_ARCHIVE_READBACK");
    },
    async get(key){const raw=await archiveStore.get(key,{type:"arrayBuffer",consistency:"strong"});return raw?new Uint8Array(raw):null;},
  };
  const capsule=createPrivateBackupCapsule(archive,config.key);
  const prefix=(ownerId:string)=>["v1",ownerId,config.sourceId].join("/")+"/";
  const sign=(anchor:Anchor)=>createHmac("sha256",config.key).update("aion-private-backup-anchor-v1\n"+JSON.stringify(anchor)).digest("hex");
  async function readAnchor(ownerId:string,key:string){
    const raw=await anchors.get(key,{type:"text",consistency:"strong"});if(raw===null)return null;
    const {anchor,proof}=signed.parse(JSON.parse(raw));
    if(anchor.ownerId!==ownerId||anchor.sourceId!==config.sourceId||key!==prefix(ownerId)+day(anchor.cutoffMs)||
      !timingSafeEqual(Buffer.from(proof,"hex"),Buffer.from(sign(anchor),"hex")))throw Error("BACKUP_ANCHOR_INVALID");
    return anchor;
  }
  async function latest(ownerId:string){
    const keys:string[]=[];
    for await(const page of anchors.list({prefix:prefix(ownerId),paginate:true})){
      for(const item of page.blobs){
        if(keys.length>=4096||!/^\d{4}-\d{2}-\d{2}$/.test(item.key.slice(prefix(ownerId).length)))throw Error("BACKUP_ANCHOR_CATALOG");
        keys.push(item.key);
      }
    }
    const key=keys.sort().at(-1);
    return key?readAnchor(ownerId,key):null;
  }
  async function publish(anchor:Anchor){
    const key=prefix(anchor.ownerId)+day(anchor.cutoffMs);
    if(!(await anchors.set(key,JSON.stringify({anchor,proof:sign(anchor)}),{onlyIfNew:true})).modified)throw Error("BACKUP_ANCHOR_CONFLICT");
    const saved=await readAnchor(anchor.ownerId,key);
    if(!saved||JSON.stringify(saved)!==JSON.stringify(anchor))throw Error("BACKUP_ANCHOR_READBACK");
  }
  return {capsule,latest,publish};
}
async function snapshot(db:AuthClient,ownerId:string,deadline:number){
  const out={POSTGRES:[] as Buffer[],BLOBS:[] as Buffer[],JOURNAL:[] as Buffer[]},ops=new Set<string>();
  let total=0;
  const check=()=>{if(Date.now()>=deadline)throw Error("BACKUP_WINDOW_EXPIRED");};
  function add(store:keyof typeof out,key:string,data:Buffer){
    check();
    const header=Buffer.from(JSON.stringify([key,data.length])+"\n");
    total+=header.length+data.length;if(total>limit)throw Error("BACKUP_DATA_LIMIT");
    out[store].push(header,data);
  }
  const schema:Record<string,unknown>={};
  for(const table of relations){
    check();
    const {rows}=await db.query<{name:string;type:string}>("SELECT column_name AS name,udt_name AS type FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",[table]);
    if(!rows.length||rows.some(x=>!/^[a-z_][a-z0-9_]*$/.test(x.name)||!supported.has(x.type)))throw Error("BACKUP_SCHEMA_UNSUPPORTED");
    schema[table]=rows;
  }
  add("POSTGRES","schema",Buffer.from(JSON.stringify(schema)));
  for(const table of edges){
    check();
    const filter=table==="reservation_buckets"?"EXISTS(SELECT 1 FROM public.budget_reservations b WHERE b.id=t.reservation_id AND b.user_id=$1)":
      table==="approval_dispatches"?"EXISTS(SELECT 1 FROM public.approvals a WHERE a.id=t.approval_id AND a.user_id=$1)":"t.user_id=$1";
    const {rows}=await db.query<{body:string}>("SELECT row_to_json(t)::text AS body FROM public."+table+" t WHERE "+filter+" ORDER BY 1 LIMIT 32769",[ownerId]);
    if(rows.length>32768)throw Error("BACKUP_DATA_LIMIT");
    for(const r of rows)add("POSTGRES",table,Buffer.from(r.body));
  }
  for(const table of tables){
    let after:string|null=null;
    for(;;){
      check();
      const batch:{rows:{id:string;body:string}[]}=await db.query<{id:string;body:string}>("SELECT id,row_to_json(t)::text AS body FROM public."+table+
        " t WHERE user_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT 32",[ownerId,after]);
      const rows=batch.rows;
      for(const r of rows){after=r.id;if(table==="operations")ops.add(r.id);add("POSTGRES",table,Buffer.from(r.body));}
      if(rows.length<32)break;
    }
  }
  const objects=getStore({name:"aion-private-objects-v1",consistency:"strong"});
  const prefix="v1/"+ownerId+"/",objectKeys:string[]=[];
  for await(const page of objects.list({prefix,paginate:true}))for(const b of page.blobs){
    check();if(objectKeys.length>=4096||!b.key.startsWith(prefix))throw Error("BACKUP_BLOB_LIMIT");objectKeys.push(b.key);
  }
  if(new Set(objectKeys).size!==objectKeys.length)throw Error("BACKUP_BLOB_DUPLICATE");
  for(const key of objectKeys.sort()){
    check();const raw=await objects.get(key,{type:"arrayBuffer",consistency:"strong"});
    if(!raw||sha(new Uint8Array(raw))!==key.split("/").at(-1))throw Error("BACKUP_BLOB_INTEGRITY");
    add("BLOBS",key,Buffer.from(raw));
  }
  const js=getStore({name:"aion-operation-journal-v1",consistency:"strong"});
  const journal=new BlobJournal({get:(key,opts)=>{check();return js.get(key,opts);},set:(key,value,opts)=>js.set(key,value,opts),async list(){
    const blobs:{key:string}[]=[];
    for await(const page of js.list({paginate:true}))for(const b of page.blobs){
      check();if(blobs.length>=4096)throw Error("BACKUP_JOURNAL_LIMIT");blobs.push({key:b.key});
    }
    if(new Set(blobs.map(b=>b.key)).size!==blobs.length)throw Error("BACKUP_JOURNAL_DUPLICATE");
    return {blobs};
  }});
  for(const entry of await journal.listSince(0)){
    check();if(!ops.has(entry.operationId))throw Error("BACKUP_FOREIGN_JOURNAL");
    add("JOURNAL","v1/"+sha(entry.eventKey),Buffer.from(JSON.stringify(entry)));
  }
  return {POSTGRES:Buffer.concat(out.POSTGRES),BLOBS:Buffer.concat(out.BLOBS),JOURNAL:Buffer.concat(out.JOURNAL)};
}
async function owner(pool:Pick<AuthPool,"query">,ownerSub:string){
  const {rows:[row]}=await pool.query<{id:string}>("SELECT id FROM users WHERE google_issuer=$1 AND google_sub=$2 AND status='ACTIVE'",[GOOGLE_ISSUER,ownerSub]);
  return row?uuid.parse(row.id):null;
}
export async function privateBackupStatus(pool:AuthPool,ownerSub:string,env:Env=process.env,verify=false,expectedOwner?:string){
  const config=hostedPrivateBackupConfig(env);
  if(!config)return {configured:false,latest:null,verification:null};
  const ownerId=await owner(pool,ownerSub);if(!ownerId||expectedOwner&&ownerId!==expectedOwner)throw Error("BACKUP_OWNER_UNAVAILABLE");
  const target=compose(config),latest=await target.latest(ownerId);
  return {configured:true,latest,verification:verify&&latest?await target.capsule.inspect(latest,latest.capsuleSha256):null};
}
/** Single-owner, off-site encrypted archive. The capture lock serializes
 * ticks; never flips production dispatch, never writes to a restore target. */
export async function runHostedPrivateBackup(pool:AuthPool,ownerSub:string,env:Env=process.env,expectedOwner?:string){
  const config=hostedPrivateBackupConfig(env);if(!config)return {status:"UNCONFIGURED" as const};
  const ownerId=await owner(pool,ownerSub);if(!ownerId||expectedOwner&&ownerId!==expectedOwner)throw Error("BACKUP_OWNER_UNAVAILABLE");
  const target=compose(config),db=await pool.connect();
  let locked=false,transaction=false;
  try{
    const {rows:[guard]}=await db.query<{locked:boolean}>("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked",["aion-private-backup:"+ownerId]);
    if(!guard?.locked)return {status:"BUSY" as const};locked=true;
    const latest=await target.latest(ownerId);
    if(latest&&day(latest.cutoffMs)===day(Date.now()))return {status:"NOT_DUE" as const,anchor:latest};
    const deadline=Date.now()+12_000;
    await db.query("BEGIN");transaction=true;
    await db.query("SET LOCAL statement_timeout='4000ms'");
    await db.query("SET LOCAL idle_in_transaction_session_timeout='6000ms'");
    await db.query("SET LOCAL lock_timeout='100ms'");
    // Avoid waiting behind live work; this brief fence blocks new dispatch
    // while reading the byte-level source twice, not during archive upload.
    const ctl=await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE NOWAIT",[ownerId]);
    if(!ctl.rows.length)throw Error("BACKUP_CONTROL_UNAVAILABLE");
    await db.query("LOCK TABLE "+relations.map(t=>"public."+t).join(",")+" IN SHARE MODE NOWAIT");
    const inflight=await db.query(`SELECT 1 FROM tasks WHERE user_id=$1 AND lease_until>clock_timestamp()
      UNION ALL SELECT 1 FROM operations WHERE user_id=$1 AND status='DISPATCHING' LIMIT 1`,[ownerId]);
    if(inflight.rows.length)return {status:"BUSY" as const};
    const first=await snapshot(db,ownerId,deadline);
    const cutoffMs=Date.now(),second=await snapshot(db,ownerId,deadline);
    if((Object.keys(first) as (keyof typeof first)[]).some(k=>!first[k].equals(second[k])))throw Error("BACKUP_SOURCE_CHANGED");
    await db.query("ROLLBACK");transaction=false;
    const scope={ownerId,sourceId:config.sourceId,snapshotId:randomUUID(),cutoffMs};
    const captured=await target.capsule.capture(scope,{async *readApproved(){
      for(const store of ["POSTGRES","BLOBS","JOURNAL"] as const){
        const data=first[store];
        for(let i=0;i<Math.max(1,data.length);i+=chunk)yield {store,ref:"block_"+String(i/chunk).padStart(4,"0"),bytes:data.subarray(i,i+chunk)};
      }
    }});
    const anchor=anchorSchema.parse({...scope,...captured});
    await target.capsule.inspect(anchor,anchor.capsuleSha256);
    await target.publish(anchor);
    return {status:"VERIFIED_ARCHIVE" as const,anchor};
  }catch(e){
    if(typeof e==="object"&&e!==null&&"code" in e&&e.code==="55P03")return {status:"BUSY" as const};
    throw e;
  }finally{
    if(transaction)await db.query("ROLLBACK").catch(()=>undefined);
    if(locked)await db.query("SELECT pg_advisory_unlock(hashtextextended($1,0))",["aion-private-backup:"+ownerId]).catch(()=>undefined);
    db.release();
  }
}
