import {staleAutomaticMemorySql} from "../memory/automatic-message-policy.js";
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
  segmentId?: string;
  segmentNo?: number;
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
  const terms=[...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[])].filter(term=>term.length>=3).slice(0,8);
  const projectId = input.projectId ?? null;
  if (projectId) {
    const { rows: [project] } = await pool.query<{ id: string }>(
      "SELECT id FROM projects WHERE user_id = $1 AND id = $2 AND status = 'ACTIVE'",
      [userId, projectId]);
    if (!project) throw new RetrievalError(404, "PROJECT_NOT_FOUND");
  }
  const limit = Number.isSafeInteger(input.limit)?Math.min(20, Math.max(1,input.limit!)):10;
  const { rows } = await pool.query<{
    id: string; conversation_id: string; project_id: string | null;
    seq: number; role: string; snippet: string; created_at: Date;
    segment_id:string|null;segment_no:number|null;
  }>(
    `SELECT m.id, m.conversation_id, m.project_id, m.seq, m.role, m.created_at,
       substring(src.content FROM greatest(1,coalesce(nullif(strpos(lower(src.content),lower($5)),0),
         (SELECT min(nullif(strpos(lower(src.content),term),0)) FROM unnest($6::text[]) term),1)-120) FOR 480) AS snippet,
       src.segment_id,src.segment_no
     FROM messages m
     JOIN conversations c ON c.user_id = m.user_id AND c.id = m.conversation_id AND c.kind = 'MAIN'
     JOIN users u ON u.id=m.user_id AND u.status='ACTIVE'
     JOIN LATERAL (
       SELECT m.content_text AS content,NULL::uuid AS segment_id,NULL::integer AS segment_no
       WHERE m.content_ref IS NULL AND m.generation_id IS NULL AND m.content_text IS NOT NULL
       UNION ALL
       SELECT s.content_text,s.id,s.segment_no FROM message_segments s
       WHERE s.user_id=m.user_id AND s.message_id=m.id AND s.content_text IS NOT NULL
         AND s.sha256=encode(sha256(convert_to(s.content_text,'UTF8')),'hex')
     ) src ON true
     WHERE m.user_id = $1
       AND m.project_id IS NOT DISTINCT FROM $2::uuid
       AND ((m.role = 'USER' AND m.status = 'RECEIVED')
         OR (m.role = 'ASSISTANT' AND m.status = 'COMPLETE'))
       AND (src.content ILIKE $3 ESCAPE '\\' OR (cardinality($6::text[])>0 AND NOT EXISTS(
         SELECT 1 FROM unnest($6::text[]) term WHERE strpos(lower(src.content),term)=0)))
       AND NOT EXISTS (SELECT 1 FROM memories blocked JOIN memory_sources ms
         ON ms.user_id=blocked.user_id AND ms.memory_id=blocked.id
         WHERE blocked.user_id=m.user_id AND blocked.project_id IS NOT DISTINCT FROM m.project_id
           AND ${staleAutomaticMemorySql} AND ms.source_type='MESSAGE'
           AND ms.source_id IN (m.id::text,m.reply_to_id::text))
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
     ORDER BY CASE WHEN strpos(lower(src.content),lower($5))>0 THEN 0 ELSE 1 END,
       m.seq DESC,src.segment_no NULLS FIRST,src.segment_id
     LIMIT $4`,
    [userId, projectId, `%${escapeLike(query)}%`, limit,query,terms]);
  return rows.map((row) => ({
    messageId: row.id, conversationId: row.conversation_id,
    projectId: row.project_id, seq: row.seq, role: row.role,
    snippet: row.snippet, createdAt: row.created_at,
    ...(row.segment_id?{segmentId:row.segment_id,segmentNo:row.segment_no??undefined}:{}),
  }));
}
