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
): Promise<void> {
  await db.query(
    `INSERT INTO audit_events
       (user_id, actor_type, actor_id, event_type, resource_type, resource_id, safe_metadata, occurred_at)
     VALUES ($1, 'USER', $2, $3, 'PROJECT_CONTEXT_LINK', $4, $5::jsonb, clock_timestamp())`,
    [userId, userId, eventType, link.id, JSON.stringify({
      projectId: link.projectId, entityType: link.entityType, entityId: link.entityId,
    })]);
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
    } else if (entityType === "CONVERSATION") {
      const { rows: [entity] } = await db.query<{ id: string }>(
        "SELECT id FROM conversations WHERE user_id = $1 AND id = $2 AND kind = 'MAIN'",
        [userId, input.entityId]);
      if (!entity) throw new ContextSharingError(404, "ENTITY_NOT_FOUND");
    } else {
      const { rows: [entity] } = await db.query<{ id: string }>(
        "SELECT id FROM memories WHERE user_id = $1 AND id = $2 AND status <> 'DELETED'",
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
      });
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
  input: { projectId: string; limit?: number },
): Promise<SharedContext> {
  const links = await listContextLinks(pool, userId, { projectId: input.projectId });
  const limit = Math.min(20, Math.max(1, Math.floor(input.limit ?? 8)));
  const result: SharedContext = {
    projectId: input.projectId, links,
    memories: [], linkedMemories: [], conversationMessages: [],
  };
  for (const link of links) {
    if (link.entityType === "PROJECT") {
      const recall = await readProjectRecall(pool, userId, { projectId: link.entityId, limit });
      for (const memory of recall) {
        result.memories.push({ ...memory, viaProjectId: link.entityId });
      }
    } else if (link.entityType === "MEMORY") {
      const { rows: [memory] } = await pool.query<{
        id: string; type: string; content: string; category: string;
      }>(
        `SELECT id, type, content, category FROM memories
         WHERE user_id = $1 AND id = $2 AND status = 'ACTIVE'
           AND last_confirmed_at IS NOT NULL AND sensitivity = 'NORMAL'
           AND valid_from <= clock_timestamp()
           AND (valid_until IS NULL OR valid_until > clock_timestamp())`,
        [userId, link.entityId]);
      if (memory) result.linkedMemories.push(memory);
    } else {
      const { rows } = await pool.query<{
        id: string; seq: number; role: string; content_text: string;
      }>(
        `SELECT m.id, m.seq, m.role, m.content_text
         FROM messages m
         WHERE m.user_id = $1 AND m.conversation_id = $2 AND m.project_id IS NULL
           AND m.content_text IS NOT NULL
           AND ((m.role = 'USER' AND m.status = 'RECEIVED')
             OR (m.role = 'ASSISTANT' AND m.status = 'COMPLETE'))
           AND NOT EXISTS (
             SELECT 1 FROM messages n
             WHERE n.user_id = m.user_id AND n.conversation_id = m.conversation_id
               AND n.project_id IS NULL AND n.revision_of_id = m.id)
         ORDER BY m.seq DESC LIMIT $3`,
        [userId, link.entityId, limit]);
      for (const row of rows.reverse()) {
        result.conversationMessages.push({
          id: row.id, seq: row.seq, role: row.role, contentText: row.content_text,
        });
      }
    }
  }
  return result;
}
