import { createHash, randomUUID } from "node:crypto";
import type { AuthPool } from "../auth/identity.js";

/**
 * Knowledge consolidation (Fases 02–03): turns a range of intact
 * conversation messages into an auditable `context_summaries` record.
 *
 * The consolidation is deliberately deterministic and extractive: it
 * stores a bounded digest of the source texts plus a source manifest
 * (message ids, sequence range and a SHA-256 over the sources). It never
 * invents synthesized claims — semantic rewriting belongs to the brain
 * layer, which can later replace `content` for the same manifest. Every
 * consolidation writes an `audit_events` row, and any later correction of
 * a covered message invalidates the summary in the same transaction as
 * the correction (see `invalidateSummariesForMessage`, called by the chat
 * revision flow), so stale consolidations never silently survive edits.
 */
export class ConsolidationError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

type Db = Pick<AuthPool, "query"> | Awaited<ReturnType<AuthPool["connect"]>>;

export interface ConsolidationSummary {
  id: string;
  conversationId: string;
  projectId: string | null;
  sourceSeqStart: number;
  sourceSeqEnd: number;
  content: string;
  messageCount: number;
  contentSha256: string;
  valid: boolean;
  createdAt: Date;
}

interface SourceRow {
  id: string;
  seq: number;
  role: string;
  content_text: string | null;
  content_ref: string | null;
}

const MAX_DIGEST_CHARS = 8000;
const MAX_LINE_CHARS = 280;

/** The same intactness discipline as buildChatContext: only final user /
 *  assistant messages, and a message that was later revised away (or whose
 *  prompt was revised away) never enters a consolidation. */
const intactSourcesSql = `
  SELECT m.id, m.seq, m.role, m.content_text, m.content_ref
  FROM messages m
  WHERE m.user_id = $1 AND m.conversation_id = $2
    AND m.project_id IS NOT DISTINCT FROM $3::uuid
    AND m.seq <= $4
    AND ((m.role = 'USER' AND m.status = 'RECEIVED')
      OR (m.role = 'ASSISTANT' AND m.status = 'COMPLETE'))
    AND NOT EXISTS (
      SELECT 1 FROM messages n
      WHERE n.user_id = m.user_id AND n.conversation_id = m.conversation_id
        AND n.project_id IS NOT DISTINCT FROM m.project_id
        AND n.revision_of_id = m.id)
    AND NOT EXISTS (
      SELECT 1 FROM messages n
      WHERE n.user_id = m.user_id AND n.conversation_id = m.conversation_id
        AND n.project_id IS NOT DISTINCT FROM m.project_id
        AND n.role = 'USER' AND n.revision_of_id = m.reply_to_id)
  ORDER BY m.seq ASC`;

function digestOf(rows: readonly SourceRow[]): { content: string; sha256: string } {
  const whole = createHash("sha256");
  const lines: string[] = [];
  let used = 0;
  for (const row of rows) {
    whole.update(row.id);
    whole.update("\n");
    whole.update(row.content_text ?? "");
    whole.update("\n");
    const text = row.content_text === null
      ? "[stored file message]"
      : row.content_text.replace(/\s+/g, " ").trim().slice(0, MAX_LINE_CHARS);
    const line = `[${row.seq}] ${row.role}: ${text}`;
    if (used + line.length + 1 <= MAX_DIGEST_CHARS) {
      lines.push(line);
      used += line.length + 1;
    }
  }
  return { content: lines.join("\n"), sha256: whole.digest("hex") };
}

export async function consolidateConversation(
  pool: AuthPool,
  userId: string,
  input: { conversationId: string; projectId?: string | null; throughSeq?: number },
): Promise<ConsolidationSummary> {
  const projectId = input.projectId ?? null;
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const { rows: [conversation] } = await db.query<{ id: string }>(
      "SELECT id FROM conversations WHERE user_id = $1 AND id = $2 AND kind = 'MAIN'",
      [userId, input.conversationId]);
    if (!conversation) throw new ConsolidationError(404, "CONVERSATION_NOT_FOUND");
    if (projectId) {
      const { rows: [project] } = await db.query<{ id: string }>(
        "SELECT id FROM projects WHERE user_id = $1 AND id = $2 AND status = 'ACTIVE' FOR SHARE",
        [userId, projectId]);
      if (!project) throw new ConsolidationError(404, "PROJECT_NOT_FOUND");
    }
    const throughSeq = input.throughSeq ?? Number.MAX_SAFE_INTEGER;
    const { rows: sources } = await db.query<SourceRow>(
      intactSourcesSql, [userId, input.conversationId, projectId, throughSeq]);
    if (!sources.length) throw new ConsolidationError(409, "NOTHING_TO_CONSOLIDATE");
    const start = sources[0]!.seq;
    const end = sources[sources.length - 1]!.seq;
    const { rows: [existing] } = await db.query<{
      id: string; content: string; source_manifest: { messageCount: number; contentSha256: string };
      created_at: Date;
    }>(
      `SELECT id, content, source_manifest, created_at FROM context_summaries
       WHERE user_id = $1 AND conversation_id = $2
         AND project_id IS NOT DISTINCT FROM $3::uuid
         AND source_seq_start = $4 AND source_seq_end = $5 AND valid`,
      [userId, input.conversationId, projectId, start, end]);
    if (existing) {
      await db.query("COMMIT");
      return {
        id: existing.id, conversationId: input.conversationId, projectId,
        sourceSeqStart: start, sourceSeqEnd: end, content: existing.content,
        messageCount: existing.source_manifest.messageCount,
        contentSha256: existing.source_manifest.contentSha256,
        valid: true, createdAt: existing.created_at,
      };
    }
    const { content, sha256 } = digestOf(sources);
    const manifest = {
      version: 1,
      kind: "EXTRACTIVE_DIGEST_V1",
      messageIds: sources.map((row) => row.id),
      messageCount: sources.length,
      contentSha256: sha256,
    };
    const id = randomUUID();
    const { rows: [inserted] } = await db.query<{ created_at: Date }>(
      `INSERT INTO context_summaries
         (id, user_id, conversation_id, project_id, source_seq_start, source_seq_end, content, source_manifest, valid)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, true)
       RETURNING created_at`,
      [id, userId, input.conversationId, projectId, start, end, content, JSON.stringify(manifest)]);
    if (!inserted) throw new Error("CONSOLIDATION_INSERT_MISSING");
    await db.query(
      `INSERT INTO audit_events
         (user_id, actor_type, actor_id, event_type, resource_type, resource_id, safe_metadata, occurred_at)
       VALUES ($1, 'USER', $2, 'MEMORY_CONSOLIDATED', 'CONVERSATION', $3, $4::jsonb, clock_timestamp())`,
      [userId, userId, input.conversationId, JSON.stringify({
        summaryId: id, projectId, sourceSeqStart: start, sourceSeqEnd: end,
        messageCount: sources.length, contentSha256: sha256,
      })]);
    await db.query("COMMIT");
    return {
      id, conversationId: input.conversationId, projectId,
      sourceSeqStart: start, sourceSeqEnd: end, content,
      messageCount: sources.length, contentSha256: sha256,
      valid: true, createdAt: inserted.created_at,
    };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

/** Invalidate every still-valid summary whose source manifest covers the
 *  given message. Called inside the correction transaction so a corrected
 *  or superseded text can never keep circulating through an old summary. */
export async function invalidateSummariesForMessage(
  db: Db,
  userId: string,
  messageId: string,
): Promise<number> {
  const { rows } = await db.query(
    `UPDATE context_summaries SET valid = false
     WHERE user_id = $1 AND valid
       AND (source_manifest -> 'messageIds') @> $2::jsonb
     RETURNING id`,
    [userId, JSON.stringify([messageId])]);
  return rows.length;
}

export async function listConsolidations(
  pool: AuthPool,
  userId: string,
  input: { conversationId: string; projectId?: string | null; includeInvalid?: boolean },
): Promise<ConsolidationSummary[]> {
  const projectId = input.projectId ?? null;
  const { rows } = await pool.query<{
    id: string; source_seq_start: number; source_seq_end: number; content: string;
    source_manifest: { messageCount: number; contentSha256: string };
    valid: boolean; created_at: Date;
  }>(
    `SELECT id, source_seq_start, source_seq_end, content, source_manifest, valid, created_at
     FROM context_summaries
     WHERE user_id = $1 AND conversation_id = $2
       AND project_id IS NOT DISTINCT FROM $3::uuid
       AND ($4 OR valid)
     ORDER BY source_seq_end DESC, created_at DESC`,
    [userId, input.conversationId, projectId, input.includeInvalid === true]);
  return rows.map((row) => ({
    id: row.id, conversationId: input.conversationId, projectId,
    sourceSeqStart: row.source_seq_start, sourceSeqEnd: row.source_seq_end,
    content: row.content, messageCount: row.source_manifest.messageCount,
    contentSha256: row.source_manifest.contentSha256,
    valid: row.valid, createdAt: row.created_at,
  }));
}
