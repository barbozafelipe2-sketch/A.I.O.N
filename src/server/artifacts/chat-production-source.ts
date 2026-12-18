export type ChatProductionSourceV1 = Readonly<{
  conversationId: string;
  messageId: string;
  taskId: string;
  generationId: string;
  version: number;
}>;

type Db = { query(sql: string, values: unknown[]): Promise<{ rows: unknown[] }> };

/** Call inside the existing delivery transaction, before its outbox/task/artifact locks.
 * Stop obtains system_controls before locking the conversation; use the same order.
 * Admit only Main Chat responses without additional source grants in this first profile.
 */
export async function assertCurrentChatProductionSource(db: Db, userId: string, ref: ChatProductionSourceV1) {
  const { rows: controls } = await db.query(
    "SELECT user_id FROM system_controls WHERE user_id=$1 AND dispatch_enabled FOR SHARE",
    [userId],
  );
  if (!controls.length) throw Error("ARTIFACT_PRODUCTION_PAUSED");
  const { rows: conversation } = await db.query(
    "SELECT id FROM conversations WHERE user_id=$1 AND id=$2 AND kind='MAIN' FOR SHARE",
    [userId, ref.conversationId],
  );
  if (!conversation.length) throw Error("ARTIFACT_SOURCE_STALE");
  // A separate statement AFTER the conversation lock sees revisions committed
  // while the lock was blocked (the default PostgreSQL READ COMMITTED).
  const { rows } = await db.query(`SELECT m.id FROM messages m
    JOIN users u ON u.id=m.user_id AND u.status='ACTIVE'
    JOIN tasks t ON t.user_id=m.user_id AND t.conversation_id=m.conversation_id
      AND t.source_message_id=m.reply_to_id AND t.result_ref=m.id::text
    WHERE m.user_id=$1 AND m.conversation_id=$2 AND m.id=$3 AND t.id=$4
      AND m.generation_id=$5 AND m.version=$6
      AND m.project_id IS NULL AND t.project_id IS NULL
      AND m.role='ASSISTANT' AND m.status='COMPLETE'
      AND t.kind='CHAT' AND t.status='COMPLETED'
      AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
      AND NOT (COALESCE(t.acceptance,'{}'::jsonb) ?| ARRAY['externalRead','chatReferences'])
      AND NOT EXISTS (SELECT 1 FROM messages newer WHERE newer.user_id=m.user_id
        AND newer.conversation_id=m.conversation_id AND newer.project_id IS NULL
        AND newer.revision_of_id IN (m.id,m.reply_to_id))
      AND NOT EXISTS (SELECT 1 FROM tasks newer WHERE newer.user_id=m.user_id
        AND newer.conversation_id=m.conversation_id AND newer.project_id IS NULL
        AND newer.kind='CHAT' AND newer.source_message_id=m.reply_to_id
        AND newer.acceptance->>'revisionOfResponseId'=m.id::text
        AND newer.status NOT IN ('FAILED','CANCELLED'))
    FOR SHARE OF u,t,m`,
    [userId, ref.conversationId, ref.messageId, ref.taskId, ref.generationId, ref.version],
  );
  if (rows.length !== 1) throw Error("ARTIFACT_SOURCE_STALE");
}
