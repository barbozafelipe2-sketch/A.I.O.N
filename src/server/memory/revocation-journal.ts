import {createHash} from "node:crypto";
import {getStore} from "@netlify/blobs";
import {z} from "zod";
import type {AuthClient,AuthPool} from "../auth/identity.js";

const uuid=z.string().uuid();
const payload=z.object({schemaVersion:z.literal(1),ownerId:uuid,projectId:uuid.nullable(),memoryId:uuid,
  version:z.number().int().positive().max(2147483647),category:z.enum(["WORK","PERSONAL","EXPERIENCE"]),
  type:z.string().min(1).max(16),sensitivity:z.enum(["NORMAL","SENSITIVE"]),
  sources:z.array(z.object({id:uuid,version:z.string().min(1).max(32)}).strict()).min(1).max(1000)}).strict()
  .refine(r=>r.projectId===null?r.category!=="WORK":r.category==="WORK","REVOCATION_SCOPE_INVALID");
type Revocation=z.infer<typeof payload>;
const envelope=z.object({record:payload,sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const hash=(value:Revocation)=>createHash("sha256").update(JSON.stringify(value),"utf8").digest("hex");
const keyOf=(r:Revocation)=>"v1/"+r.ownerId+"/"+r.memoryId;
export interface MemoryRevocationJournal{
  append(record:Revocation):Promise<void>;
  list(ownerId:string):Promise<Revocation[]>;
}
// The dedicated store contains IDs and versions only, never forgotten text.
// On retry the same memory id must match byte-for-byte. This is separate from
// the paid operation journal, so no artificial cost/dispatch intent exists.
export function netlifyMemoryRevocations(store=getStore({name:"aion-memory-revocations-v1",consistency:"strong"})):MemoryRevocationJournal{
  const read=async(key:string)=>{
    const raw=await store.get(key,{type:"text",consistency:"strong"});
    if(raw===null)throw Error("MEMORY_REVOCATION_MISSING");
    const e=envelope.parse(JSON.parse(raw));
    if(keyOf(e.record)!==key||hash(e.record)!==e.sha256)throw Error("MEMORY_REVOCATION_INTEGRITY");
    return e.record;
  };
  return {
    async append(input){
      const record=payload.parse(input),key=keyOf(record);
      await store.set(key,JSON.stringify({record,sha256:hash(record)}),{onlyIfNew:true});
      if(hash(await read(key))!==hash(record))throw Error("MEMORY_REVOCATION_CONFLICT");
    },
    async list(ownerId){
      const owner=uuid.parse(ownerId),prefix="v1/"+owner+"/";
      const {blobs}=await store.list({prefix});
      const out:Revocation[]=[];
      for(const item of blobs){
        const record=await read(item.key);
        if(record.ownerId!==owner)throw Error("MEMORY_REVOCATION_SCOPE");
        out.push(record);
      }
      return out.sort((a,b)=>a.memoryId.localeCompare(b.memoryId));
    },
  };
}
/** Called after the scoped UPDATE, before transaction commit. A failed
 * independent write aborts the transaction rather than acknowledging a
 * revocation that an older backup could forget. A write followed by DB
 * rollback is intentionally conservative during restore: the owner asked
 * to forget; replay suppresses it even if the HTTP response was lost. */
export async function recordMemoryRevocation(db:AuthClient,journal:MemoryRevocationJournal,
  ownerId:string,projectId:string|null,memoryId:string){
  const {rows:[memory]}=await db.query<{version:number;category:string;type:string;sensitivity:string}>(`
    SELECT version,category,type,sensitivity FROM memories WHERE user_id=$1 AND project_id IS NOT DISTINCT FROM $2::uuid AND id=$3
      AND status IN ('DELETED','REVOKED')`,[ownerId,projectId,memoryId]);
  const {rows:sources}=await db.query<{id:string;version:string}>(`
    SELECT DISTINCT source_id AS id,source_version AS version FROM memory_sources
    WHERE user_id=$1 AND memory_id=$2 AND source_type='MESSAGE' ORDER BY id,version LIMIT 1001`,[ownerId,memoryId]);
  if(!memory)throw Error("MEMORY_REVOCATION_SCOPE");
  await journal.append(payload.parse({schemaVersion:1,ownerId,projectId,memoryId,...memory,sources}));
}
/** Restore adapter contract for the operations owner. Read the original
 * site's trusted independent journal, NOT the restored snapshot's copy.
 * Caller must fence/quarantine the target and attest the full source listing.
 * This function does not enable dispatch or claim restore homologation. */
export async function replayMemoryRevocations(pool:AuthPool,ownerId:string,source:MemoryRevocationJournal){
  const owner=uuid.parse(ownerId),records=await source.list(owner);
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const {rows:[control]}=await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 AND NOT dispatch_enabled FOR UPDATE",[owner]);
    if(!control)throw Error("MEMORY_RESTORE_NOT_QUARANTINED");
    for(const input of records){
      const r=payload.parse(input);
      if(r.ownerId!==owner)throw Error("MEMORY_REVOCATION_SCOPE");
      const state=r.projectId===null?"DELETED":"REVOKED";
      if(r.projectId!==null){
        const {rows:[project]}=await db.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2",[owner,r.projectId]);
        if(!project)throw Error("MEMORY_RESTORE_PROJECT_MISSING");
      }
      // If the memory did not yet exist at the snapshot, restore only the
      // tombstone, with no text, so an old source cannot generate it again.
      await db.query(`INSERT INTO memories(id,user_id,project_id,category,type,status,content,source_kind,sensitivity,valid_from,version)
        VALUES($1,$2,$3,$4,$5,$6,'','OWNER_MESSAGE',$7,clock_timestamp(),$8)
        ON CONFLICT(id) DO NOTHING`,[r.memoryId,owner,r.projectId,r.category,r.type,state,r.sensitivity,r.version]);
      const {rows:[updated]}=await db.query(`UPDATE memories SET status=$4,content='',version=GREATEST(version,$5),updated_at=clock_timestamp()
        WHERE id=$1 AND user_id=$2 AND project_id IS NOT DISTINCT FROM $3::uuid RETURNING id`,[r.memoryId,owner,r.projectId,state,r.version]);
      if(!updated)throw Error("MEMORY_RESTORE_TOMBSTONE_CONFLICT");
      for(const s of r.sources){
        await db.query(`INSERT INTO memory_sources(user_id,memory_id,source_type,source_id,source_version)
          SELECT $1,$2,'MESSAGE',$3,$4 WHERE NOT EXISTS (SELECT 1 FROM memory_sources WHERE user_id=$1 AND memory_id=$2 AND source_type='MESSAGE' AND source_id=$3 AND source_version=$4)`,
          [owner,r.memoryId,s.id,s.version]);
      }
      await db.query(`UPDATE context_summaries cs SET valid=false,content=''
        WHERE cs.user_id=$1 AND cs.project_id IS NOT DISTINCT FROM $2::uuid
          AND EXISTS (SELECT 1 FROM memory_sources src WHERE src.user_id=$1 AND src.memory_id=$3 AND src.source_type='MESSAGE'
            AND ((cs.source_manifest->'messageIds') ? src.source_id OR EXISTS (
              SELECT 1 FROM messages reply WHERE reply.user_id=cs.user_id AND reply.conversation_id=cs.conversation_id
                AND reply.project_id IS NOT DISTINCT FROM cs.project_id AND reply.reply_to_id::text=src.source_id
                AND (cs.source_manifest->'messageIds') ? reply.id::text)))`,[owner,r.projectId,r.memoryId]);
    }
    await db.query("COMMIT");
    return {replayed:records.length,dispatchEnabled:false as const};
  }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}

/** Reconcile the operator's isolated recovered schema (not operational
 * tables). It has no constraints/defaults, so explicitly supply every
 * mandatory tombstone field. Caller already owns the quarantine transaction.
 * Original sealed evidence remains intact; only the recovery projection is
 * suppressed. No public schema or runtime dispatch is touched. */
export async function replayQuarantineMemoryRevocations(db:Pick<AuthClient,"query">,ownerId:string,source:MemoryRevocationJournal){
  const owner=uuid.parse(ownerId),records=await source.list(owner);
  for(const input of records){
    const r=payload.parse(input);
    if(r.ownerId!==owner)throw Error("MEMORY_REVOCATION_SCOPE");
    const state=r.projectId===null?"DELETED":"REVOKED";
    const existing=await db.query<{user_id:string;project_id:string|null}>("SELECT user_id,project_id FROM recovered.memories WHERE id=$1",[r.memoryId]);
    if(existing.rows.length>1||existing.rows.some(m=>m.user_id!==owner||m.project_id!==r.projectId))throw Error("MEMORY_RESTORE_TOMBSTONE_CONFLICT");
    if(!existing.rows.length){
      await db.query(`INSERT INTO recovered.memories(id,user_id,project_id,category,type,status,content,source_kind,sensitivity,valid_from,version,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,'','OWNER_MESSAGE',$7,clock_timestamp(),$8,clock_timestamp(),clock_timestamp())`,
        [r.memoryId,owner,r.projectId,r.category,r.type,state,r.sensitivity,r.version]);
    }else await db.query(`UPDATE recovered.memories SET status=$4,content='',version=GREATEST(version,$5),updated_at=clock_timestamp()
      WHERE id=$1 AND user_id=$2 AND project_id IS NOT DISTINCT FROM $3::uuid`,[r.memoryId,owner,r.projectId,state,r.version]);
    for(const s of r.sources)await db.query(`INSERT INTO recovered.memory_sources(id,user_id,memory_id,source_type,source_id,source_version,created_at)
      SELECT gen_random_uuid(),$1,$2,'MESSAGE',$3,$4,clock_timestamp()
      WHERE NOT EXISTS (SELECT 1 FROM recovered.memory_sources WHERE user_id=$1 AND memory_id=$2 AND source_type='MESSAGE' AND source_id=$3 AND source_version=$4)`,
      [owner,r.memoryId,s.id,s.version]);
    await db.query(`UPDATE recovered.context_summaries cs SET valid=false,content='' WHERE cs.user_id=$1 AND cs.project_id IS NOT DISTINCT FROM $2::uuid
      AND EXISTS (SELECT 1 FROM recovered.memory_sources s WHERE s.user_id=$1 AND s.memory_id=$3 AND s.source_type='MESSAGE'
        AND ((cs.source_manifest->'messageIds') ? s.source_id OR EXISTS(SELECT 1 FROM recovered.messages m WHERE m.user_id=cs.user_id
          AND m.conversation_id=cs.conversation_id AND m.project_id IS NOT DISTINCT FROM cs.project_id
          AND m.reply_to_id::text=s.source_id AND (cs.source_manifest->'messageIds') ? m.id::text)))`,[owner,r.projectId,r.memoryId]);
  }
  const digest=createHash("sha256").update(JSON.stringify(records),"utf8").digest("hex");
  if(createHash("sha256").update(JSON.stringify(await source.list(owner)),"utf8").digest("hex")!==digest)
    throw Error("MEMORY_REVOCATION_SOURCE_CHANGED");
  return {count:records.length,sha256:digest};
}

/** Last read after the quarantine COMMIT, before issuing a verification receipt.
 * A changed external journal invalidates the drill. Never resume or roll back
 * live work on this path. Keep the quarantined copy for investigation. */
export async function verifyQuarantineRevocations(db:Pick<AuthClient,"query">,ownerId:string,
  source:MemoryRevocationJournal,expected:{count:number;sha256:string}){
  const owner=uuid.parse(ownerId);
  const records=await source.list(owner);
  const digest=createHash("sha256").update(JSON.stringify(records),"utf8").digest("hex");
  if(records.length!==expected.count||digest!==expected.sha256)throw Error("MEMORY_REVOCATION_SOURCE_CHANGED");
  const {rows}=await db.query<{ok:boolean}>(`
    SELECT count(*)=1 AND bool_and(coalesce(count=$1 AND sha256=$2,false)) AS ok FROM quarantine.memory_revocations
  `,[expected.count,expected.sha256]);
  if(rows[0]?.ok!==true)throw Error("MEMORY_REVOCATION_RECEIPT_MISMATCH");
  for(const input of records){
    const r=payload.parse(input);
    if(r.ownerId!==owner)throw Error("MEMORY_REVOCATION_SCOPE");
    const found=await db.query<{ok:boolean}>(`
      SELECT count(*)=1 AND bool_and(coalesce(m.user_id=$1 AND m.project_id IS NOT DISTINCT FROM $2::uuid
          AND m.status=$4 AND m.content='' AND m.version>=$5,false))
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_to_recordset($6::jsonb) AS wanted(id text,version text)
          WHERE NOT EXISTS (SELECT 1 FROM recovered.memory_sources s WHERE s.user_id=$1
            AND s.memory_id=$3 AND s.source_type='MESSAGE' AND s.source_id=wanted.id AND s.source_version=wanted.version)
        )
        AND NOT EXISTS (
          SELECT 1 FROM recovered.context_summaries cs
          JOIN recovered.memory_sources s ON s.user_id=cs.user_id AND s.memory_id=$3 AND s.source_type='MESSAGE'
          WHERE cs.user_id=$1 AND cs.project_id IS NOT DISTINCT FROM $2::uuid
            AND (cs.valid IS DISTINCT FROM false OR cs.content IS DISTINCT FROM '')
            AND ((cs.source_manifest->'messageIds') ? s.source_id OR EXISTS(
              SELECT 1 FROM recovered.messages reply WHERE reply.user_id=cs.user_id
                AND reply.conversation_id=cs.conversation_id AND reply.project_id IS NOT DISTINCT FROM cs.project_id
                AND reply.reply_to_id::text=s.source_id AND (cs.source_manifest->'messageIds') ? reply.id::text))
        ) AS ok
      FROM recovered.memories m WHERE m.id=$3
    `,[owner,r.projectId,r.memoryId,r.projectId===null?"DELETED":"REVOKED",r.version,JSON.stringify(r.sources)]);
    if(found.rows[0]?.ok!==true)throw Error("MEMORY_REVOCATION_PROJECTION_MISMATCH");
  }
  if(createHash("sha256").update(JSON.stringify(await source.list(owner)),"utf8").digest("hex")!==digest)
    throw Error("MEMORY_REVOCATION_SOURCE_CHANGED");
}
