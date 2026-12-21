import {foldedSql,recallTerms} from "./recall-terms.js";
import { randomUUID } from "node:crypto";
import type { AuthPool } from "../auth/identity.js";
import {invalidateMemorySourceSummaries} from "./automatic-message-policy.js";
import {recordMemoryRevocation,type MemoryRevocationJournal} from "./revocation-journal.js";

/**
 * Personal & experiential memory (Fases 02–03): the write path the schema
 * always had but no service implemented. It mirrors the project memory
 * discipline of `project-recall.ts`, applied to the owner's Main scope
 * (`project_id IS NULL`) and the PERSONAL / EXPERIENCE categories:
 *
 * - a memory is proposed as a CANDIDATE from one intact owner message and
 *   is never recalled before explicit confirmation;
 * - confirmation requires the provenance message to still be intact (not
 *   revised away, same stored version);
 * - recall returns only ACTIVE, confirmed, in-window, NORMAL-sensitivity
 *   items whose source is still intact and that have no live successor;
 * - corrections replace the text in place under optimistic versioning;
 *   forgetting is a soft delete (`status = 'DELETED'`), so the item can
 *   never resurface through recall, search or consolidation.
 */
export class PersonalMemoryError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export type PersonalMemoryCategory = "PERSONAL" | "EXPERIENCE";
export type PersonalMemoryType =
  | "PREFERENCE" | "FACT" | "DECISION" | "RESTRICTION"
  | "COMMITMENT" | "EXPERIENCE" | "HYPOTHESIS" | "PROCEDURE";

const CATEGORIES: readonly string[] = ["PERSONAL", "EXPERIENCE"];
const TYPES: readonly string[] = [
  "PREFERENCE", "FACT", "DECISION", "RESTRICTION",
  "COMMITMENT", "EXPERIENCE", "HYPOTHESIS", "PROCEDURE",
];

export interface PersonalMemory {
  id: string;
  category: string;
  type: string;
  status: string;
  content: string;
  sensitivity: string;
  canonicalKey: string | null;
  version: number;
  lastConfirmedAt: Date | null;
  sourceId: string;
  sourceVersion: string;
}

type MemoryRow = Omit<PersonalMemory, "lastConfirmedAt"> & { last_confirmed_at: Date | null };

const memoryColumns =
  "mem.id, mem.category, mem.type, mem.status, mem.content, mem.sensitivity, " +
  "mem.canonical_key AS \"canonicalKey\", mem.version, mem.last_confirmed_at, " +
  "src.source_id AS \"sourceId\", src.source_version AS \"sourceVersion\"";

const mapRow = (row: MemoryRow): PersonalMemory => ({
  id: row.id, category: row.category, type: row.type, status: row.status,
  content: row.content, sensitivity: row.sensitivity,
  canonicalKey: row.canonicalKey, version: row.version,
  lastConfirmedAt: row.last_confirmed_at, sourceId: row.sourceId,
  sourceVersion: row.sourceVersion,
});

/** A Main-scope owner message is intact only while it is final and no
 *  newer message in the same conversation revises it. Mirrors the project
 *  recall provenance check, with the project predicate inverted. */
const intactMainMessage = (alias: string) => `
  ${alias}.project_id IS NULL
  AND ${alias}.role = 'USER'
  AND ${alias}.status IN ('RECEIVED', 'COMPLETE')
  AND NOT EXISTS (
    SELECT 1 FROM messages newer
    WHERE newer.user_id = ${alias}.user_id
      AND newer.project_id IS NULL
      AND newer.conversation_id = ${alias}.conversation_id
      AND newer.role = 'USER'
      AND newer.revision_of_id = ${alias}.id
      AND newer.seq > ${alias}.seq)`;

function readContent(raw: unknown): string {
  if (typeof raw !== "string") throw new PersonalMemoryError(400, "INVALID_MEMORY");
  const content = raw.trim();
  if (!content || content.length > 4000 || content.includes(String.fromCharCode(0))) {
    throw new PersonalMemoryError(400, "INVALID_MEMORY");
  }
  return content;
}

// Serialize this scope's proposal, confirmation and forget mutations. A
// candidate cannot slip through the interval between a tombstone check and
// confirmation. This is soft suppression in the live DB, not a restore proof.
async function lockPersonalMemoryWrites(db:Pick<AuthPool,"query">,userId:string){
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,2846309))",["aion:personal-memory:"+userId]);
}
async function personalSourceForgotten(db:Pick<AuthPool,"query">,userId:string,sourceId:string){
  const {rows:[row]}=await db.query<{blocked:boolean}>(`
    SELECT EXISTS (
      SELECT 1 FROM memories mem
      JOIN memory_sources src ON src.user_id=mem.user_id AND src.memory_id=mem.id
      WHERE mem.user_id=$1 AND mem.project_id IS NULL
        AND mem.category IN ('PERSONAL','EXPERIENCE') AND mem.status='DELETED'
        AND src.source_type='MESSAGE' AND src.source_id=$2
    ) AS blocked
  `,[userId,sourceId]);
  // Missing/unreadable proof must not allow recreating content.
  return row?.blocked!==false;
}

export async function proposePersonalMemory(
  pool: AuthPool,
  userId: string,
  input: {
    category: string; type: string; content: unknown; sourceMessageId: string;
    sensitivity?: string; canonicalKey?: string | null;
  },
): Promise<PersonalMemory> {
  if (!CATEGORIES.includes(input.category) || !TYPES.includes(input.type)) {
    throw new PersonalMemoryError(400, "INVALID_MEMORY");
  }
  const sensitivity = input.sensitivity ?? "NORMAL";
  if (sensitivity !== "NORMAL" && sensitivity !== "SENSITIVE") {
    throw new PersonalMemoryError(400, "INVALID_MEMORY");
  }
  const content = readContent(input.content);
  const canonicalKey = typeof input.canonicalKey === "string" && input.canonicalKey.trim()
    ? input.canonicalKey.trim().slice(0, 200) : null;
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await lockPersonalMemoryWrites(db,userId);
    const { rows: [source] } = await db.query<{ id: string; version: number }>(
      `SELECT msg.id, msg.version FROM messages msg
       WHERE msg.user_id = $1 AND msg.id = $2 AND ${intactMainMessage("msg")}`,
      [userId, input.sourceMessageId]);
    if (!source) throw new PersonalMemoryError(404, "SOURCE_NOT_FOUND");
    if(await personalSourceForgotten(db,userId,source.id))throw new PersonalMemoryError(409,"MEMORY_SOURCE_SUPPRESSED");
    let supersedesId: string | null = null;
    if (canonicalKey) {
      const { rows: [prior] } = await db.query<{ id: string }>(
        `SELECT id FROM memories
         WHERE user_id = $1 AND project_id IS NULL AND canonical_key = $2
           AND category IN ('PERSONAL','EXPERIENCE') AND status = 'ACTIVE'
         ORDER BY created_at DESC LIMIT 1`,
        [userId, canonicalKey]);
      supersedesId = prior?.id ?? null;
    }
    const id = randomUUID();
    await db.query(
      `INSERT INTO memories
         (id, user_id, project_id, category, type, status, canonical_key, content,
          source_kind, sensitivity, valid_from, supersedes_id)
       VALUES ($1, $2, NULL, $3, $4, 'CANDIDATE', $5, $6, 'OWNER_MESSAGE', $7, clock_timestamp(), $8)`,
      [id, userId, input.category, input.type, canonicalKey, content, sensitivity, supersedesId]);
    await db.query(
      `INSERT INTO memory_sources (user_id, memory_id, source_type, source_id, source_version)
       VALUES ($1, $2, 'MESSAGE', $3, $4)`,
      [userId, id, source.id, String(source.version)]);
    const { rows: [created] } = await db.query<MemoryRow>(
      `SELECT ${memoryColumns} FROM memories mem
       JOIN memory_sources src ON src.user_id = mem.user_id AND src.memory_id = mem.id
       WHERE mem.user_id = $1 AND mem.id = $2`,
      [userId, id]);
    await db.query("COMMIT");
    if (!created) throw new Error("PERSONAL_MEMORY_CREATE_MISSING");
    return mapRow(created);
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

export async function confirmPersonalMemory(
  pool: AuthPool,
  userId: string,
  input: { memoryId: string; expectedVersion: number },
): Promise<PersonalMemory | null> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await lockPersonalMemoryWrites(db,userId);
    const { rows: [memory] } = await db.query<{
      status: string; version: number; supersedes_id: string | null; canonical_key:string|null;
      source_id: string; source_version: string;
    }>(
      `SELECT mem.status, mem.version, mem.supersedes_id, mem.canonical_key,
              src.source_id, src.source_version
       FROM memories mem
       JOIN memory_sources src ON src.user_id = mem.user_id AND src.memory_id = mem.id
       WHERE mem.user_id = $1 AND mem.id = $2 AND mem.project_id IS NULL
         AND mem.category IN ('PERSONAL', 'EXPERIENCE')
       FOR UPDATE OF mem`,
      [userId, input.memoryId]);
    if (!memory || memory.status !== "CANDIDATE" || memory.version !== input.expectedVersion) {
      await db.query("ROLLBACK");
      return null;
    }
    const { rows: [intact] } = await db.query<{ id: string }>(
      `SELECT msg.id FROM messages msg
       WHERE msg.user_id = $1 AND msg.id = $2 AND ${intactMainMessage("msg")}
         AND $3 = msg.version::text`,
      [userId, memory.source_id, memory.source_version]);
    if (!intact||await personalSourceForgotten(db,userId,memory.source_id)) {
      await db.query("ROLLBACK");
      return null;
    }
    // Compare against the current canonical value while holding the scope lock.
    // Competing candidates must be proposed anew after another owner decision.
    if(memory.canonical_key){
      const {rows:active}=await db.query<{id:string}>(`
        SELECT id FROM memories WHERE user_id=$1 AND project_id IS NULL
          AND category IN ('PERSONAL','EXPERIENCE') AND canonical_key=$2
          AND status='ACTIVE' FOR UPDATE`,[userId,memory.canonical_key]);
      if(active.length>1||(active[0]?.id??null)!==memory.supersedes_id){
        await db.query("ROLLBACK");return null;
      }
    }
    if (memory.supersedes_id) {
      await db.query(
        `UPDATE memories SET status = 'SUPERSEDED', version = version + 1, updated_at = clock_timestamp()
         WHERE user_id = $1 AND id = $2 AND status = 'ACTIVE'`,
        [userId, memory.supersedes_id]);
      await invalidateMemorySourceSummaries(db,userId,null,memory.supersedes_id);
    }
    const { rows: [updated] } = await db.query<MemoryRow>(
      `UPDATE memories mem
       SET status = 'ACTIVE', last_confirmed_at = clock_timestamp(),
           version = mem.version + 1, updated_at = clock_timestamp()
       FROM memory_sources src
       WHERE mem.user_id = $1 AND mem.id = $2
         AND src.user_id = mem.user_id AND src.memory_id = mem.id
       RETURNING ${memoryColumns}`,
      [userId, input.memoryId]);
    await db.query("COMMIT");
    return updated ? mapRow(updated) : null;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

/** With `content`: an owner correction of an ACTIVE memory. Without:
 *  forget it (soft delete). Both under optimistic versioning. */
export async function changePersonalMemory(
  pool: AuthPool,
  userId: string,
  input: { memoryId: string; expectedVersion: number; content?: unknown },
  journal?:MemoryRevocationJournal,
): Promise<PersonalMemory | null> {
  const correcting = input.content !== undefined;
  const content = correcting ? readContent(input.content) : null;
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await lockPersonalMemoryWrites(db,userId);
    const { rows: [updated] } = await db.query<MemoryRow>(
      correcting
        ? `UPDATE memories mem
           SET content = $4, source_kind = 'OWNER_CORRECTION',
               version = mem.version + 1, updated_at = clock_timestamp()
           FROM memory_sources src
           WHERE mem.user_id = $1 AND mem.id = $2 AND mem.version = $3
             AND mem.project_id IS NULL AND mem.category IN ('PERSONAL', 'EXPERIENCE')
             AND mem.status = 'ACTIVE'
             AND src.user_id = mem.user_id AND src.memory_id = mem.id
           RETURNING ${memoryColumns}`
        : `UPDATE memories mem
           SET status = 'DELETED', version = mem.version + 1, updated_at = clock_timestamp()
           FROM memory_sources src
           WHERE mem.user_id = $1 AND mem.id = $2 AND mem.version = $3
             AND mem.project_id IS NULL AND mem.category IN ('PERSONAL', 'EXPERIENCE')
             AND mem.status IN ('CANDIDATE', 'ACTIVE')
             AND src.user_id = mem.user_id AND src.memory_id = mem.id
           RETURNING ${memoryColumns}`,
      correcting
        ? [userId, input.memoryId, input.expectedVersion, content]
        : [userId, input.memoryId, input.expectedVersion]);
    if(updated){
      if(!correcting&&journal)await recordMemoryRevocation(db,journal,userId,null,input.memoryId);
      await invalidateMemorySourceSummaries(db,userId,null,input.memoryId);
    }
    await db.query("COMMIT");
    return updated ? mapRow(updated) : null;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

/** Recall: only confirmed, live, in-window, NORMAL personal/experiential
 *  memories whose provenance message is still intact. */
export async function readPersonalRecall(
  pool: Pick<AuthPool,"query">,
  userId: string,
  input: { limit?: number; linkedToProject?:string; lock?:boolean; queryText?:string; pinnedIds?:readonly string[] } = {},
): Promise<PersonalMemory[]> {
  const limit = Math.min(50, Math.max(1, Math.floor(input.limit ?? 20)));
  const terms=input.pinnedIds||input.lock?[]:recallTerms(input.queryText??"");
  const ranked=terms.length>0;
  const sql=`SELECT ${memoryColumns}
     FROM memories mem
     JOIN memory_sources src ON src.user_id = mem.user_id AND src.memory_id = mem.id
     JOIN messages msg ON msg.user_id = mem.user_id AND msg.id::text = src.source_id
     WHERE mem.user_id = $1 AND mem.project_id IS NULL
       AND mem.category IN ('PERSONAL', 'EXPERIENCE')
       AND mem.status = 'ACTIVE'
       AND mem.last_confirmed_at IS NOT NULL AND mem.last_confirmed_at<=clock_timestamp()
       AND mem.sensitivity = 'NORMAL'
       AND mem.valid_from <= clock_timestamp()
       AND (mem.valid_until IS NULL OR mem.valid_until > clock_timestamp())
       AND ${intactMainMessage("msg")}
       AND src.source_version = msg.version::text
       AND src.source_type='MESSAGE'
       AND NOT EXISTS (
         SELECT 1 FROM memories blocked JOIN memory_sources prior
           ON prior.user_id=blocked.user_id AND prior.memory_id=blocked.id
         WHERE blocked.user_id=mem.user_id AND blocked.project_id IS NULL
           AND blocked.status IN ('DELETED','REVOKED') AND prior.source_type='MESSAGE'
           AND prior.source_id=src.source_id)
       AND NOT EXISTS (
         SELECT 1 FROM memories successor
         WHERE successor.user_id = mem.user_id
           AND successor.supersedes_id = mem.id
           AND successor.status IN ('ACTIVE', 'DELETED','REVOKED'))
       AND ($3::uuid IS NULL OR EXISTS (
         SELECT 1 FROM project_context_links l JOIN projects p ON p.id=l.project_id AND p.user_id=l.user_id AND p.status='ACTIVE'
         WHERE l.user_id=mem.user_id AND l.project_id=$3 AND l.entity_type='MEMORY'
           AND l.relation='SHARED_CONTEXT' AND l.entity_id=mem.id))
     ${input.pinnedIds?"AND mem.id=ANY($4::uuid[])":""}
    -- The live canonical value may be phrased differently than its
    -- intact owner source. Match provenance/type only as lower-ranked
    -- evidence; never return or re-inject the source's obsolete content.
    ${ranked?`AND EXISTS(SELECT 1 FROM unnest($4::text[]) q(term)
      WHERE strpos(${foldedSql("mem.content")},q.term)>0 OR strpos(${foldedSql("mem.type")},q.term)>0
        OR strpos(left(${foldedSql("msg.content_text")},4000),q.term)>0)`:""}
     ORDER BY ${ranked?`(SELECT count(*) FROM unnest($4::text[]) AS terms(term) WHERE strpos(${foldedSql("mem.content")},terms.term)>0) DESC,
       (SELECT count(*) FROM unnest($4::text[]) AS terms(term) WHERE strpos(${foldedSql("mem.type")},terms.term)>0) DESC,
       (SELECT count(*) FROM unnest($4::text[]) AS terms(term) WHERE strpos(left(${foldedSql("msg.content_text")},4000),terms.term)>0) DESC,`:""}
       mem.last_confirmed_at DESC,mem.created_at DESC,mem.id DESC
     LIMIT $2 ${input.lock?"FOR SHARE OF mem,src,msg":""}`;
  // Rank before limiting, so an older confirmed decision is not discarded.
  const {rows}=await pool.query<MemoryRow>(sql,[userId,limit,input.linkedToProject??null,
    ...(input.pinnedIds?[input.pinnedIds]:ranked?[terms]:[])]);
  return rows.map(mapRow);
}

/** Management listing for the owner: candidates awaiting confirmation and
 *  live items. DELETED / SUPERSEDED items are never listed. */
export async function listPersonalMemories(
  pool: AuthPool,
  userId: string,
  input: { limit?: number } = {},
): Promise<PersonalMemory[]> {
  const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 50)));
  const { rows } = await pool.query<MemoryRow>(
    `SELECT ${memoryColumns}
     FROM memories mem
     JOIN memory_sources src ON src.user_id = mem.user_id AND src.memory_id = mem.id
     WHERE mem.user_id = $1 AND mem.project_id IS NULL
       AND mem.category IN ('PERSONAL', 'EXPERIENCE')
       AND mem.status IN ('CANDIDATE', 'ACTIVE')
     ORDER BY mem.created_at DESC
     LIMIT $2`,
    [userId, limit]);
  return rows.map(mapRow);
}
