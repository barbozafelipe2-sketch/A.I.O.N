import {z} from "zod";
import type {AuthPool} from "../auth/identity.js";
import {recordMemoryRevocation,type MemoryRevocationJournal} from "./revocation-journal.js";

const input=z.object({projectId:z.string().uuid(),limit:z.number().int().min(1).max(20).default(8)}).strict();

// Admission stores owner prompts as RECEIVED; COMPLETE is retained for
// imported owner messages. A replacement invalidates the prior source.
const intactOwnerMessage=`msg.project_id=p.id AND msg.role='USER' AND msg.status IN ('RECEIVED','COMPLETE')
  AND NOT EXISTS(SELECT 1 FROM messages newer WHERE newer.user_id=msg.user_id
    AND newer.project_id=msg.project_id AND newer.conversation_id=msg.conversation_id
    AND newer.role='USER' AND newer.revision_of_id=msg.id AND newer.seq>msg.seq)
  AND ms.source_version=msg.version::text`;

/** Narrow Phase 03 reader. A linkage to the same owner's confirmed project
 * message is required. Personal, sensitive and unconfirmed items are never
 * returned; this module does not inject text into a model. */
export async function readProjectRecall(pool:Pick<AuthPool,"query">,ownerId:string,raw:unknown,pinnedIds?:readonly string[],queryText?:string,lock=false){
  const owner=z.string().uuid().parse(ownerId),{projectId,limit}=input.parse(raw);
  const terms=pinnedIds?[]:[...new Set((queryText??"").slice(0,2000).toLowerCase()
    .match(/[\p{L}\p{N}]{4,40}/gu)??[])].slice(0,12);
  const ranked=terms.length>0;
  const select=`
    SELECT m.id,m.type,m.content,m.version,source.source_id,source.source_version${ranked?",m.last_confirmed_at":""}
    FROM projects p JOIN users u ON u.id=p.user_id AND u.status='ACTIVE'
    JOIN memories m ON m.user_id=p.user_id AND m.project_id=p.id
    JOIN LATERAL (
      SELECT ms.source_id,ms.source_version
      FROM memory_sources ms JOIN messages msg ON msg.user_id=ms.user_id AND msg.id::text=ms.source_id
      
      WHERE ms.user_id=m.user_id AND ms.memory_id=m.id AND ms.source_type='MESSAGE'
        AND ${intactOwnerMessage}
        AND NOT EXISTS (SELECT 1 FROM memories blocked JOIN memory_sources prior
          ON prior.user_id=blocked.user_id AND prior.memory_id=blocked.id
          WHERE blocked.user_id=m.user_id AND blocked.project_id=m.project_id
            AND blocked.status='REVOKED' AND prior.source_type='MESSAGE'
            AND prior.source_id=ms.source_id)
      ORDER BY ms.created_at DESC,ms.id LIMIT 1 ${lock?"FOR SHARE OF ms,msg":""}
    ) source ON true
    WHERE p.user_id=$1 AND p.id=$2 AND p.status='ACTIVE'
      AND m.category='WORK' AND m.status='ACTIVE' AND m.sensitivity='NORMAL'
      AND m.last_confirmed_at IS NOT NULL AND m.last_confirmed_at<=clock_timestamp()
      AND m.valid_from<=clock_timestamp() AND (m.valid_until IS NULL OR m.valid_until>clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM memories successor WHERE successor.user_id=m.user_id
        AND successor.project_id=m.project_id AND successor.supersedes_id=m.id AND successor.status IN ('ACTIVE','REVOKED'))
      AND octet_length(m.content)<=4000
      ${pinnedIds?"AND m.id=ANY($4::uuid[])":""}
    ORDER BY m.last_confirmed_at DESC,m.id LIMIT ${ranked?"512":"$3"} ${lock?"FOR SHARE OF p,m":""}
  `;
  // Preserve the original query for no terms and pinned proof reads. Scoring
  // inspects at most 512 eligible project memories; older outliers outside
  // this recency window are intentionally not recovered by lexical ranking.
  const sql=ranked?`WITH shortlist AS MATERIALIZED (${select})
    SELECT m.id,m.type,m.content,m.version,m.source_id,m.source_version FROM shortlist m
    ORDER BY (SELECT count(*) FROM unnest($4::text[]) AS terms(term)
      WHERE strpos(lower(m.content),terms.term)>0) DESC,
      m.last_confirmed_at DESC,m.id LIMIT $3`:select;
  const {rows}=await pool.query<{id:string;type:string;content:string;version:number;source_id:string;source_version:string}>(
    sql,[owner,projectId,limit,...(pinnedIds?[pinnedIds]:ranked?[terms]:[])]);
  return rows;
}

async function withProjectMemoryWrite<T>(pool:AuthPool,ownerId:string,projectId:string,
  run:(db:Awaited<ReturnType<AuthPool["connect"]>>)=>Promise<T>){
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,2846310))",["aion:project-memory:"+ownerId+":"+projectId]);
    const outcome=await run(db);
    await db.query("COMMIT");
    return outcome;
  }catch(error){
    await db.query("ROLLBACK").catch(()=>undefined);
    throw error;
  }finally{db.release();}
}

const confirmation=z.object({
  projectId:z.string().uuid(),
  memoryId:z.string().uuid(),
  expectedVersion:z.number().int().min(1).max(2147483646),
}).strict();

/** Only an explicitly confirmed candidate with intact source may activate.
 * The caller must obtain ownerId from an authenticated administrative action;
 * model output is not a confirmation and cannot call this in the runtime. */
export async function confirmProjectMemory(pool:AuthPool,ownerId:string,raw:unknown){
  const owner=z.string().uuid().parse(ownerId),x=confirmation.parse(raw);
  return withProjectMemoryWrite(pool,owner,x.projectId,async db=>{
  const {rows:[row]}=await db.query<{id:string;version:number}>(
    "UPDATE memories m SET status='ACTIVE',last_confirmed_at=clock_timestamp(),updated_at=clock_timestamp(),version=m.version+1 "+
    "FROM projects p JOIN users u ON u.id=p.user_id AND u.status='ACTIVE' WHERE p.user_id=$1 AND p.id=$2 AND p.status='ACTIVE' AND m.user_id=p.user_id AND m.project_id=p.id "+
    "AND m.id=$3 AND m.version=$4 AND m.status='CANDIDATE' AND m.category='WORK' AND m.sensitivity='NORMAL' "+
    "AND m.valid_from<=clock_timestamp() AND (m.valid_until IS NULL OR m.valid_until>clock_timestamp()) AND octet_length(m.content)<=4000 "+
    "AND EXISTS(SELECT 1 FROM memory_sources ms JOIN messages msg ON msg.user_id=ms.user_id AND msg.id::text=ms.source_id "+
    `WHERE ms.user_id=m.user_id AND ms.memory_id=m.id AND ms.source_type='MESSAGE' AND ${intactOwnerMessage}
      AND NOT EXISTS(SELECT 1 FROM memories revoked
        JOIN memory_sources prior ON prior.user_id=revoked.user_id AND prior.memory_id=revoked.id
        WHERE revoked.user_id=m.user_id AND revoked.project_id=m.project_id
          AND revoked.category='WORK' AND revoked.status='REVOKED'
          AND prior.source_type='MESSAGE' AND prior.source_id=ms.source_id))
    RETURNING m.id,m.version`,
    [owner,x.projectId,x.memoryId,x.expectedVersion]);
  return row??null;
  });
}

const change=confirmation.extend({content:z.string().trim().min(1).refine(s=>Buffer.byteLength(s,"utf8")<=4000&&!s.includes(String.fromCharCode(0))).optional()}).strict();

/** A manual correction retains its original source linkage but records that
 * the value was supplied by the owner. Revocation is soft and never reactivates
 * an older version or erases the original conversation. */
export async function changeProjectMemory(pool:AuthPool,ownerId:string,raw:unknown,journal?:MemoryRevocationJournal){
  const owner=z.string().uuid().parse(ownerId),x=change.parse(raw);
  return withProjectMemoryWrite(pool,owner,x.projectId,async db=>{
  const {rows:[row]}=await db.query<{id:string;version:number;status:"ACTIVE"|"REVOKED"}>(`
    UPDATE memories m SET status=CASE WHEN $5::text IS NULL THEN 'REVOKED' ELSE 'ACTIVE' END,
      content=COALESCE($5::text,m.content),
      source_kind=CASE WHEN $5::text IS NULL THEN m.source_kind ELSE 'OWNER_CORRECTION' END,
      last_confirmed_at=CASE WHEN $5::text IS NULL THEN m.last_confirmed_at ELSE clock_timestamp() END,
      updated_at=clock_timestamp(),version=m.version+1
    FROM projects p JOIN users u ON u.id=p.user_id AND u.status='ACTIVE'
    WHERE p.user_id=$1 AND p.id=$2 AND p.status='ACTIVE' AND m.user_id=p.user_id AND m.project_id=p.id
      AND m.id=$3 AND m.version=$4 AND m.status='ACTIVE' AND m.category='WORK' AND m.sensitivity='NORMAL'
      AND ($5::text IS NULL OR (m.valid_from<=clock_timestamp() AND (m.valid_until IS NULL OR m.valid_until>clock_timestamp())
        AND NOT EXISTS(SELECT 1 FROM memories successor WHERE successor.user_id=m.user_id
          AND successor.project_id=m.project_id AND successor.supersedes_id=m.id AND successor.status IN ('ACTIVE','REVOKED'))
        AND EXISTS(SELECT 1 FROM memory_sources ms JOIN messages msg ON msg.user_id=ms.user_id AND msg.id::text=ms.source_id
          WHERE ms.user_id=m.user_id AND ms.memory_id=m.id AND ms.source_type='MESSAGE' AND ${intactOwnerMessage})))
    RETURNING m.id,m.version,m.status
  `,[owner,x.projectId,x.memoryId,x.expectedVersion,x.content??null]);
  if(row?.status==="REVOKED"){
    if(journal)await recordMemoryRevocation(db,journal,owner,x.projectId,x.memoryId);
    await db.query(`
      UPDATE context_summaries cs SET valid=false,content=''
      WHERE cs.user_id=$1 AND cs.project_id=$2
        AND EXISTS (SELECT 1 FROM memory_sources src
          WHERE src.user_id=$1 AND src.memory_id=$3 AND src.source_type='MESSAGE'
            AND ((cs.source_manifest->'messageIds') ? src.source_id OR EXISTS (
              SELECT 1 FROM messages reply WHERE reply.user_id=cs.user_id
                AND reply.conversation_id=cs.conversation_id AND reply.project_id=cs.project_id
                AND reply.reply_to_id::text=src.source_id
                AND (cs.source_manifest->'messageIds') ? reply.id::text)))
    `,[owner,x.projectId,x.memoryId]);
  }
  return row??null;
  });
}

/** Recheck the exact provenance used to compose the prompt in the dispatch transaction. */
export async function verifyProjectRecall(db:Pick<AuthPool,"query">,userId:string,projectId:string|null,
  pins:readonly {id:string;version:number;sourceId:string;sourceVersion:string}[]){
  if(!pins.length)return true;
  if(!projectId||pins.length>4)return false;
  const rows=await readProjectRecall(db,userId,{projectId,limit:pins.length},pins.map(p=>p.id),undefined,true);
  return pins.every(pin=>rows.some(row=>row.id===pin.id&&row.version===pin.version&&
    row.source_id===pin.sourceId&&row.source_version===pin.sourceVersion));
}
