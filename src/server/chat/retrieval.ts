import type { AuthPool } from "../auth/identity.js";

/**
 * Intelligent retrieval over past conversations (Fases 02–03): a bounded,
 * owner-scoped text search across the Main conversation, optionally inside
 * exactly one project.
 *
 * Correction discipline is inherited from the context builder: a message
 * that was later revised away never matches, and neither does an
 * assistant answer whose prompt was revised away — corrected or deleted
 * history does not come back as if nothing had happened. Only final
 * messages with inline text are searchable; stored-file messages are
 * reopened through the scope-correct file recovery path instead.
 */
export class RetrievalError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export interface HistoryHit {
  messageId: string;
  conversationId: string;
  projectId: string | null;
  seq: number;
  role: string;
  snippet: string;
  createdAt: Date;
}

const escapeLike = (value: string) =>
  value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");

export async function searchConversationHistory(
  pool: AuthPool,
  userId: string,
  input: { query: string; projectId?: string | null; limit?: number },
): Promise<HistoryHit[]> {
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (query.length < 3 || query.length > 120 || query.includes(String.fromCharCode(0))) {
    throw new RetrievalError(400, "INVALID_QUERY");
  }
  const projectId = input.projectId ?? null;
  if (projectId) {
    const { rows: [project] } = await pool.query<{ id: string }>(
      "SELECT id FROM projects WHERE user_id = $1 AND id = $2 AND status = 'ACTIVE'",
      [userId, projectId]);
    if (!project) throw new RetrievalError(404, "PROJECT_NOT_FOUND");
  }
  const limit = Math.min(20, Math.max(1, Math.floor(input.limit ?? 10)));
  const { rows } = await pool.query<{
    id: string; conversation_id: string; project_id: string | null;
    seq: number; role: string; snippet: string; created_at: Date;
  }>(
    `SELECT m.id, m.conversation_id, m.project_id, m.seq, m.role, m.created_at,
       CASE WHEN octet_length(m.content_text) <= 480 THEN m.content_text
            ELSE left(m.content_text, 480) END AS snippet
     FROM messages m
     JOIN conversations c ON c.user_id = m.user_id AND c.id = m.conversation_id AND c.kind = 'MAIN'
     WHERE m.user_id = $1
       AND m.project_id IS NOT DISTINCT FROM $2::uuid
       AND ((m.role = 'USER' AND m.status = 'RECEIVED')
         OR (m.role = 'ASSISTANT' AND m.status = 'COMPLETE'))
       AND m.content_text ILIKE $3 ESCAPE '\\'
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
     ORDER BY m.seq DESC
     LIMIT $4`,
    [userId, projectId, `%${escapeLike(query)}%`, limit]);
  return rows.map((row) => ({
    messageId: row.id, conversationId: row.conversation_id,
    projectId: row.project_id, seq: row.seq, role: row.role,
    snippet: row.snippet, createdAt: row.created_at,
  }));
}
