import { appendConversationEvent } from "./events.js";

type Client = {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  release(): void;
};
type Pool = { connect(): Promise<Client> };
type LocalChatLease = Readonly<{ userId: string; taskId: string; worker: string; fence: number }>;

async function transaction<T>(pool: Pool, body: (client: Client) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await body(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
  }
}

// Isolated deterministic fixture, never a production executor. It does not accept a
// callback, tool, provider, arbitrary work definition, result text, or network target.
export async function claimLocalChat(pool: Pool, userId: string, taskId: string, worker: string): Promise<LocalChatLease | null> {
  if (!/^fixture-[a-z0-9-]{1,64}$/.test(worker)) throw new Error("LOCAL_FIXTURE_ONLY");
  return transaction(pool, async db => {
    const { rows: [conversation] } = await db.query<{ id: string }>(`
      SELECT c.id FROM conversations c JOIN tasks t ON t.user_id=c.user_id AND t.conversation_id=c.id
      WHERE t.user_id=$1 AND t.id=$2 AND t.kind='CHAT' AND t.project_id IS NULL
      FOR UPDATE OF c
    `, [userId, taskId]);
    if (!conversation) return null;
    const { rows: [claim] } = await db.query<{ fence: number; version: number }>(`
      WITH ready AS (
        SELECT t.id FROM tasks t INNER JOIN outbox o ON o.aggregate_id=t.id AND o.user_id=t.user_id
        WHERE t.user_id=$1 AND t.id=$2 AND t.kind='CHAT' AND t.project_id IS NULL AND t.available_at<=clock_timestamp()
          AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
          AND (t.status='QUEUED' OR (t.status='RUNNING' AND t.lease_owner LIKE 'fixture-%'
            AND t.lease_until<=clock_timestamp()))
          AND o.event_type='CHAT_ACCEPTED' AND o.event_key=('CHAT_ACCEPTED:' || t.id::text)
          AND o.published_at IS NULL AND o.available_at<=clock_timestamp()
        FOR UPDATE OF t SKIP LOCKED
      )
      UPDATE tasks t SET status='RUNNING',lease_owner=$3,lease_until=clock_timestamp()+interval '30 seconds',
        fence=t.fence+1,version=t.version+1,updated_at=clock_timestamp()
      FROM ready WHERE t.id=ready.id AND t.user_id=$1 RETURNING t.fence,t.version
    `, [userId, taskId, worker]);
    if (!claim) return null;
    await appendConversationEvent(db, { userId, conversationId: conversation.id, eventType: "TASK_RUNNING",
      entityId: taskId, entityVersion: claim.version });
    return { userId, taskId, worker, fence: claim.fence };
  });
}

export async function finishLocalChat(pool: Pool, lease: LocalChatLease) {
  if (!/^fixture-[a-z0-9-]{1,64}$/.test(lease.worker)) throw new Error("LOCAL_FIXTURE_ONLY");
  const { userId, taskId, worker, fence } = lease;
  return transaction(pool, async db => {
    const eventKey = "CHAT_ACCEPTED:" + taskId;
    const { rows: [target] } = await db.query<{ conversation_id: string; source_message_id: string }>(`
      SELECT t.conversation_id,t.source_message_id FROM tasks t
      JOIN conversations c ON c.id=t.conversation_id AND c.user_id=t.user_id
      JOIN messages m ON m.id=t.source_message_id AND m.user_id=t.user_id AND m.conversation_id=c.id AND m.project_id IS NULL
      WHERE t.user_id=$1 AND t.id=$2 AND t.kind='CHAT' AND t.project_id IS NULL AND c.kind='MAIN' AND m.role='USER'
      FOR UPDATE OF c
    `, [userId, taskId]);
    if (!target) return { kind: "STALE" } as const;
    const { rows: [changed] } = await db.query<{ id: string; version: number }>(`
      UPDATE tasks t SET status='COMPLETED',lease_owner=NULL,lease_until=NULL,version=version+1,updated_at=clock_timestamp()
      WHERE t.user_id=$1 AND t.id=$2 AND t.status='RUNNING' AND t.lease_owner=$3 AND t.fence=$4
        AND t.lease_until>clock_timestamp() AND t.pause_requested_at IS NULL AND t.cancel_requested_at IS NULL
        AND EXISTS (SELECT 1 FROM outbox o WHERE o.user_id=$1 AND o.aggregate_id=$2
          AND o.event_key=$5 AND o.event_type='CHAT_ACCEPTED' AND o.published_at IS NULL)
      RETURNING t.id,t.version
    `, [userId, taskId, worker, fence, eventKey]);
    if (!changed) return { kind: "STALE" } as const;
    const { rows: [reply] } = await db.query<{ id: string }>(`
      INSERT INTO messages(user_id,conversation_id,reply_to_id,role,content_text,status,seq)
      SELECT $1,$2,$3,'ASSISTANT','[Teste local] Tarefa de chat concluída.','COMPLETE',COALESCE(MAX(seq),0)+1
      FROM messages WHERE user_id=$1 AND conversation_id=$2 RETURNING id
    `, [userId, target.conversation_id, target.source_message_id]);
    if (!reply) throw new Error("LOCAL_REPLY_MISSING");
    await db.query("UPDATE tasks SET result_ref=$3,result_version=1 WHERE user_id=$1 AND id=$2",
      [userId, taskId, reply.id]);
    await db.query("INSERT INTO inbox_receipts(user_id,event_key,result_ref,processed_at) VALUES ($1,$2,$3,clock_timestamp())", [userId, eventKey, reply.id]);
    const { rows: [ack] } = await db.query<{ id: string }>(`
      UPDATE outbox SET published_at=clock_timestamp(),delivery_count=delivery_count+1
      WHERE user_id=$1 AND aggregate_id=$2 AND event_key=$3 AND published_at IS NULL RETURNING id
    `, [userId, taskId, eventKey]);
    if (!ack) throw new Error("LOCAL_OUTBOX_ACK_MISSING");
    await appendConversationEvent(db, { userId, conversationId: target.conversation_id,
      eventType: "MESSAGE_COMPLETED", entityId: reply.id, entityVersion: 1 });
    await appendConversationEvent(db, { userId, conversationId: target.conversation_id,
      eventType: "TASK_COMPLETED", entityId: taskId, entityVersion: changed.version });
    return { kind: "COMPLETED", replyId: reply.id } as const;
  });
}
