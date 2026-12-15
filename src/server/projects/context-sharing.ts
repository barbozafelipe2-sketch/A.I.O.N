import { randomUUID } from "node:crypto";
import type { AuthPool } from "../auth/identity.js";
import { readProjectRecall } from "../memory/project-recall.js";

type ProjectRecallItem = Awaited<ReturnType<typeof readProjectRecall>>[number];

/**
 * Shared context by explicit authorization (Fase 03): the activation of
 * the `project_context_links` table, which until now existed only in the
 * schema.
 *
 * Default is isolation. A project sees another project's confirmed
 * memories, a specific memory, or the Main conversation's recent history
 * ONLY while an explicit link row — created by the owner, for exactly
 * that pair, and revocable at any time — exists. Grants and revocations
 * are recorded in `audit_events`. Links are same-owner by construction:
 * both sides are validated against the caller's account, so a link can
 * never reach another account's data, and SENSITIVE memories never flow
 * even under an explicit link.
 */
export class ContextSharingError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export const SHARED_CONTEXT_RELATION = "SHARED_CONTEXT";
export type ContextEntityType = "PROJECT" | "CONVERSATION" | "MEMORY";
const ENTITY_TYPES: readonly string[] = ["PROJECT", "CONVERSATION", "MEMORY"];

export interface ContextLink {
  id: string;
  projectId: string;
  entityType: ContextEntityType;
  entityId: string;
  relation: string;
  createdAt: Date;
}

export interface SharedContext {
  projectId: string;
  links: ContextLink[];
  memories: (ProjectRecallItem & { viaProjectId: string })[];
  linkedMemories: { id: string; type: string; content: string; category: string }[];
  conversationMessages: { id: string; seq: number; role: string; contentText: string }[];
  nextLinkId?:string|null;
}

interface LinkRow {
  id: string; project_id: string; entity_type: string; entity_id: string;
  relation: string; created_at: Date;
}

const mapLink = (row: LinkRow): ContextLink => ({
  id: row.id, projectId: row.project_id,
  entityType: row.entity_type as ContextEntityType, entityId: row.entity_id,
  relation: row.relation, createdAt: row.created_at,
});

async function requireActiveProject(
  db: Pick<AuthPool, "query">, userId: string, projectId: string, lock = false,
): Promise<void> {
  const { rows: [project] } = await db.query<{ id: string }>(
    `SELECT id FROM projects WHERE user_id = $1 AND id = $2 AND status = 'ACTIVE'${lock ? " FOR SHARE" : ""}`,
    [userId, projectId]);
  if (!project) throw new ContextSharingError(404, "PROJECT_NOT_FOUND");
}

async function audit(
  db: Pick<AuthPool, "query">, userId: string,
  eventType: string, link: { id: string; projectId: string; entityType: string; entityId: string },
  snapshot?:readonly SnapshotItem[],
): Promise<void> {
  await db.query(
    `INSERT INTO audit_events
       (user_id, actor_type, actor_id, event_type, resource_type, resource_id, safe_metadata, occurred_at)
     VALUES ($1, 'USER', $2, $3, 'PROJECT_CONTEXT_LINK', $4, $5::jsonb, clock_timestamp())`,
    [userId, userId, eventType, link.id, JSON.stringify({
      projectId: link.projectId, entityType: link.entityType, entityId: link.entityId,
      ...(snapshot?{snapshotVersion:1,snapshot}:{}),
    })]);
}

type SnapshotItem={id:string;version:number};
const snapshotLimit=8,linkPageSize=12,contextByteLimit=24_000;
function parseSnapshot(value:unknown):Map<string,number>{
  const pinned=new Map<string,number>();
  if(!Array.isArray(value)||value.length>snapshotLimit)return pinned;
  for(const item of value){
    if(!item||typeof item.id!=="string"||!(/^[0-9a-f-]{36}$/i.test(item.id))||!Number.isSafeInteger(item.version)||item.version<1)return new Map();
    pinned.set(item.id,item.version);
  }
  return pinned;
}

export async function authorizeContextLink(
  pool: AuthPool,
  userId: string,
  input: { projectId: string; entityType: string; entityId: string },
): Promise<ContextLink> {
  if (!ENTITY_TYPES.includes(input.entityType)) {
    throw new ContextSharingError(400, "INVALID_ENTITY_TYPE");
  }
  const entityType = input.entityType as ContextEntityType;
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await requireActiveProject(db, userId, input.projectId, true);
    let snapshot:SnapshotItem[]|undefined;
    // The linked entity must belong to the same owner. A foreign,
    // nonexistent or ineligible entity is indistinguishable: NOT_FOUND.
    if (entityType === "PROJECT") {
      if (input.entityId === input.projectId) {
        throw new ContextSharingError(400, "INVALID_ENTITY");
      }
      const { rows: [entity] } = await db.query<{ id: string }>(
        "SELECT id FROM projects WHERE user_id = $1 AND id = $2 AND status = 'ACTIVE'",
        [userId, input.entityId]);
      if (!entity) throw new ContextSharingError(404, "ENTITY_NOT_FOUND");
      snapshot=(await readProjectRecall(db,userId,{projectId:input.entityId,limit:snapshotLimit})).map(({id,version})=>({id,version}));
    } else if (entityType === "CONVERSATION") {
      const { rows: [entity] } = await db.query<{ id: string }>(
        "SELECT id FROM conversations WHERE user_id = $1 AND id = $2 AND kind = 'MAIN'",
        [userId, input.entityId]);
      if (!entity) throw new ContextSharingError(404, "ENTITY_NOT_FOUND");
      const {rows}=await db.query<SnapshotItem>(`
        SELECT id,version FROM messages
         WHERE user_id=$1 AND conversation_id=$2 AND project_id IS NULL
           AND content_text IS NOT NULL AND octet_length(content_text)<=4000
           AND ((role='USER' AND status='RECEIVED') OR (role='ASSISTANT' AND status='COMPLETE'))
         ORDER BY seq DESC,id LIMIT $3
      `,[userId,input.entityId,snapshotLimit]);
      snapshot=rows;
    } else {
      const { rows: [entity] } = await db.query<{ id: string }>(
        "SELECT id FROM memories WHERE user_id = $1 AND id = $2 AND status = 'ACTIVE' AND sensitivity='NORMAL' AND last_confirmed_at IS NOT NULL",
        [userId, input.entityId]);
      if (!entity) throw new ContextSharingError(404, "ENTITY_NOT_FOUND");
    }
    const id = randomUUID();
    const { rows: [inserted] } = await db.query<LinkRow>(
      `INSERT INTO project_context_links (id, user_id, project_id, entity_type, entity_id, relation)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (project_id, entity_type, entity_id, relation) DO NOTHING
       RETURNING id, project_id, entity_type, entity_id, relation, created_at`,
      [id, userId, input.projectId, entityType, input.entityId, SHARED_CONTEXT_RELATION]);
    const link = inserted ?? (await db.query<LinkRow>(
      `SELECT id, project_id, entity_type, entity_id, relation, created_at
       FROM project_context_links
       WHERE user_id = $1 AND project_id = $2 AND entity_type = $3 AND entity_id = $4 AND relation = $5`,
      [userId, input.projectId, entityType, input.entityId, SHARED_CONTEXT_RELATION])).rows[0];
    if (!link) throw new Error("CONTEXT_LINK_MISSING");
    if (inserted) {
      await audit(db, userId, "CONTEXT_LINK_GRANTED", {
        id: link.id, projectId: input.projectId, entityType, entityId: input.entityId,
      },snapshot);
    }
    await db.query("COMMIT");
    return mapLink(link);
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

export async function revokeContextLink(
  pool: AuthPool,
  userId: string,
  input: { projectId: string; linkId: string },
): Promise<boolean> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await requireActiveProject(db, userId, input.projectId, true);
    const { rows: [removed] } = await db.query<LinkRow>(
      `DELETE FROM project_context_links
       WHERE user_id = $1 AND project_id = $2 AND id = $3
       RETURNING id, project_id, entity_type, entity_id, relation, created_at`,
      [userId, input.projectId, input.linkId]);
    if (!removed) {
      await db.query("ROLLBACK");
      return false;
    }
    await audit(db, userId, "CONTEXT_LINK_REVOKED", {
      id: removed.id, projectId: removed.project_id,
      entityType: removed.entity_type, entityId: removed.entity_id,
    });
    await db.query("COMMIT");
    return true;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

export async function listContextLinks(
  pool: AuthPool,
  userId: string,
  input: { projectId: string },
): Promise<ContextLink[]> {
  await requireActiveProject(pool, userId, input.projectId);
  const { rows } = await pool.query<LinkRow>(
    `SELECT id, project_id, entity_type, entity_id, relation, created_at
     FROM project_context_links
     WHERE user_id = $1 AND project_id = $2 AND relation = $3
     ORDER BY created_at ASC`,
    [userId, input.projectId, SHARED_CONTEXT_RELATION]);
  return rows.map(mapLink);
}

/**
 * Resolve the shared context of a project: exactly what the live links
 * authorize, nothing more. With no links the result is empty by
 * construction — isolation is the default, not an error.
 */
export async function readSharedContext(
  pool: AuthPool,
  userId: string,
  input: { projectId: string; limit?: number; afterLinkId?:string },
): Promise<SharedContext> {
  const db=await pool.connect();
  try{
  await db.query("BEGIN");
  await requireActiveProject(db,userId,input.projectId,true);
  const {rows:locked}=await db.query<LinkRow&{snapshot:unknown}>(`
    SELECT l.id,l.project_id,l.entity_type,l.entity_id,l.relation,l.created_at,proof.safe_metadata->'snapshot' AS snapshot
    FROM project_context_links l LEFT JOIN LATERAL (
      SELECT a.safe_metadata FROM audit_events a
      WHERE a.user_id=l.user_id AND a.resource_type='PROJECT_CONTEXT_LINK' AND a.event_type='CONTEXT_LINK_GRANTED'
        AND a.resource_id=l.id::text AND a.safe_metadata->>'projectId'=l.project_id::text
        AND a.safe_metadata->>'entityId'=l.entity_id::text AND a.safe_metadata->>'entityType'=l.entity_type
        AND a.safe_metadata->>'snapshotVersion'='1'
      ORDER BY a.occurred_at DESC LIMIT 1
    ) proof ON true
    WHERE l.user_id=$1 AND l.project_id=$2 AND l.relation=$3 AND ($4::uuid IS NULL OR l.id>$4)
    ORDER BY l.id LIMIT $5 FOR SHARE OF l
  `,[userId,input.projectId,SHARED_CONTEXT_RELATION,input.afterLinkId??null,linkPageSize+1]);
  const page=locked.slice(0,linkPageSize);
  const links=page.map(mapLink);
  const pins=new Map(page.map(row=>[row.id,parseSnapshot(row.snapshot)]));
  const limit = Number.isSafeInteger(input.limit)?Math.min(20, Math.max(1,input.limit!)):8;
  const result: SharedContext = {
    projectId: input.projectId, links,nextLinkId:locked.length>linkPageSize?(links.at(-1)?.id??null):null,
    memories: [], linkedMemories: [], conversationMessages: [],
  };
  const items:(()=>number)[][]=[];
  for (const link of links) {
    const perLink:(()=>number)[]=[];
    items.push(perLink);
    const pinned=pins.get(link.id);
    if(link.entityType!=="MEMORY"&&!pinned?.size)continue;
    if (link.entityType === "PROJECT") {
      const recall = await readProjectRecall(db, userId, { projectId: link.entityId, limit:snapshotLimit },[...pinned!.keys()]);
      for (const memory of recall) {
        if(pinned!.get(memory.id)===memory.version)perLink.push(()=>accept(memory.id,memory.content,()=>result.memories.push({ ...memory, viaProjectId: link.entityId })));
      }
    } else if (link.entityType === "MEMORY") {
      const { rows: [memory] } = await db.query<{
        id: string; type: string; content: string; category: string;
      }>(
        `SELECT mem.id, mem.type, mem.content, mem.category FROM memories mem
         WHERE mem.user_id = $1 AND mem.id = $2 AND mem.status = 'ACTIVE'
           AND mem.last_confirmed_at IS NOT NULL AND mem.sensitivity = 'NORMAL' AND octet_length(mem.content)<=4000
           AND mem.valid_from <= clock_timestamp()
           AND (mem.valid_until IS NULL OR mem.valid_until > clock_timestamp())
           AND (mem.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.user_id=mem.user_id AND p.id=mem.project_id AND p.status='ACTIVE'))
           AND EXISTS (SELECT 1 FROM project_context_links l WHERE l.user_id=mem.user_id AND l.project_id=$3
             AND l.id=$4 AND l.entity_type='MEMORY' AND l.entity_id=mem.id AND l.relation='SHARED_CONTEXT')
           AND NOT EXISTS (SELECT 1 FROM memories successor WHERE successor.user_id=mem.user_id
             AND successor.project_id IS NOT DISTINCT FROM mem.project_id AND successor.supersedes_id=mem.id
             AND successor.status IN ('ACTIVE','REVOKED','DELETED'))
           AND EXISTS (SELECT 1 FROM memory_sources src JOIN messages msg ON msg.user_id=src.user_id AND msg.id::text=src.source_id
             WHERE src.user_id=mem.user_id AND src.memory_id=mem.id AND src.source_type='MESSAGE'
               AND src.source_version=msg.version::text AND msg.project_id IS NOT DISTINCT FROM mem.project_id
               AND msg.role='USER' AND msg.status IN ('RECEIVED','COMPLETE')
               AND NOT EXISTS (SELECT 1 FROM messages newer WHERE newer.user_id=msg.user_id
                 AND newer.conversation_id=msg.conversation_id AND newer.project_id IS NOT DISTINCT FROM msg.project_id AND newer.revision_of_id=msg.id)
               AND NOT EXISTS (SELECT 1 FROM memories blocked JOIN memory_sources prior ON prior.user_id=blocked.user_id AND prior.memory_id=blocked.id
                 WHERE blocked.user_id=mem.user_id AND blocked.project_id IS NOT DISTINCT FROM mem.project_id
                   AND blocked.status IN ('DELETED','REVOKED') AND prior.source_type='MESSAGE' AND prior.source_id=src.source_id))`,
        [userId, link.entityId, input.projectId, link.id]);
      if (memory) perLink.push(()=>accept(memory.id,memory.content,()=>result.linkedMemories.push(memory)));
    } else {
      const { rows } = await db.query<{
        id: string; seq: number; role: string; content_text: string;version:number;
      }>(
        `SELECT m.id, m.seq, m.role, m.content_text,m.version
         FROM messages m
         WHERE m.user_id = $1 AND m.conversation_id = $2 AND m.project_id IS NULL
           AND m.id=ANY($6::uuid[]) AND m.content_text IS NOT NULL AND octet_length(m.content_text)<=4000
           AND ((m.role = 'USER' AND m.status = 'RECEIVED')
             OR (m.role = 'ASSISTANT' AND m.status = 'COMPLETE'))
           AND NOT EXISTS (
             SELECT 1 FROM messages n
             WHERE n.user_id = m.user_id AND n.conversation_id = m.conversation_id
               AND n.project_id IS NULL AND n.revision_of_id IN (m.id,m.reply_to_id))
           AND EXISTS (SELECT 1 FROM project_context_links l WHERE l.user_id=m.user_id
             AND l.project_id=$4 AND l.id=$5 AND l.entity_type='CONVERSATION' AND l.entity_id=m.conversation_id
             AND l.relation='SHARED_CONTEXT')
           AND NOT EXISTS (SELECT 1 FROM memories blocked JOIN memory_sources src
             ON src.user_id=blocked.user_id AND src.memory_id=blocked.id
             WHERE blocked.user_id=m.user_id AND blocked.project_id IS NULL
               AND blocked.status IN ('DELETED','REVOKED') AND src.source_type='MESSAGE'
               AND src.source_id IN (m.id::text,m.reply_to_id::text))
         ORDER BY m.seq DESC LIMIT $3`,
        [userId, link.entityId, snapshotLimit, input.projectId, link.id,[...pinned!.keys()]]);
      for (const row of rows.reverse()) {
        if(pinned!.get(row.id)===row.version)perLink.push(()=>accept(row.id,row.content_text,()=>result.conversationMessages.push({
          id: row.id, seq: row.seq, role: row.role, contentText: row.content_text,
        })));
      }
    }
  }
  let bytes=0,used=0;
  const seen=new Set<string>();
  function accept(id:string,text:string,append:()=>void){
    const size=Buffer.byteLength(text,"utf8");
    if(seen.has(id)||used>=limit||bytes+size>contextByteLimit)return 0;
    seen.add(id);bytes+=size;used++;append();return 1;
  }
  for(let rank=0;rank<snapshotLimit&&used<limit;rank++)
    for(const group of items)group[rank]?.();
  result.conversationMessages.sort((a,b)=>a.seq-b.seq);
  await db.query("COMMIT");return result;
  }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
