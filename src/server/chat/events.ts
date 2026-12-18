type EventDb = {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
};

type ConversationEvent = {
  eventSeq: number;
  eventType: "MESSAGE_RECEIVED" | "TASK_QUEUED" | "TASK_RUNNING" |
    "TASK_COMPLETED" | "MESSAGE_COMPLETED" | "SEGMENT_COMMITTED" | "TASK_BLOCKED" | "TASK_RECOVERED" | "TASK_RECONCILING" | "MESSAGE_PARTIAL" | "TASK_PARTIAL" | "TASK_WAITING_BUDGET" | "TASK_MISSION_UPDATED";
  entityId: string;
  entityVersion: number;
  createdAt: Date;
};

export async function lockConversation(db: EventDb, userId: string, conversationId: string) {
  const { rows } = await db.query(
    "SELECT id FROM conversations WHERE user_id=$1 AND id=$2 FOR UPDATE",
    [userId, conversationId],
  );
  return rows.length === 1;
}

/** Caller must hold the conversation row lock in the projection's transaction. */
export async function appendConversationEvent(db: EventDb, input: {
  userId: string;
  conversationId: string;
  eventType: ConversationEvent["eventType"];
  entityId: string;
  entityVersion: number;
}) {
  await db.query(`
    WITH cursor AS (
      UPDATE conversations SET event_seq=event_seq+1
      WHERE user_id=$1 AND id=$2 RETURNING event_seq
    )
    INSERT INTO conversation_events (user_id, conversation_id, event_seq, event_type, entity_id, entity_version)
    SELECT $1,$2,event_seq,$3,$4,$5 FROM cursor
  `, [input.userId, input.conversationId, input.eventType, input.entityId, input.entityVersion]);
}

/** The user ID is derived from the validated session. Events carry metadata only. */
export async function readConversationEvents(db: EventDb, input: {
  userId: string; conversationId: string; after: number; limit: number; projectId?:string|null;
}) {
  if (!Number.isSafeInteger(input.after) || input.after < 0 || input.after > 2_147_483_647 ||
      !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) {
    return { kind: "INVALID_PAGE" } as const;
  }
  const { rows } = await db.query<(ConversationEvent | { eventSeq: null }) & { latestSeq: number; visible:boolean }>(`
    SELECT c.event_seq AS "latestSeq", e.event_seq AS "eventSeq", e.event_type AS "eventType", e.entity_id AS "entityId",
      e.entity_version AS "entityVersion", e.created_at AS "createdAt",
      CASE WHEN e.event_type LIKE 'TASK_%' THEN EXISTS(SELECT 1 FROM tasks t WHERE t.user_id=c.user_id AND t.conversation_id=c.id AND t.id=e.entity_id AND t.project_id IS NOT DISTINCT FROM $5::uuid AND t.acceptance->'chatMissionInternal' IS DISTINCT FROM 'true'::jsonb)
           ELSE EXISTS(SELECT 1 FROM messages m WHERE m.user_id=c.user_id AND m.conversation_id=c.id AND m.id=e.entity_id AND m.project_id IS NOT DISTINCT FROM $5::uuid
             AND NOT EXISTS(SELECT 1 FROM tasks internal WHERE internal.user_id=m.user_id AND internal.conversation_id=m.conversation_id
             AND internal.project_id IS NOT DISTINCT FROM m.project_id AND internal.acceptance->'chatMissionInternal'='true'::jsonb
             AND internal.source_message_id=COALESCE(m.reply_to_id,m.id))) END AS visible
    FROM conversations c LEFT JOIN LATERAL (
      SELECT event_seq,event_type,entity_id,entity_version,created_at FROM conversation_events
      WHERE user_id=c.user_id AND conversation_id=c.id AND event_seq>$3
      ORDER BY event_seq LIMIT $4
    ) e ON true
    WHERE c.user_id=$1 AND c.id=$2 AND ($5::uuid IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=c.user_id AND p.id=$5::uuid AND p.status='ACTIVE'))
    ORDER BY e.event_seq
  `, [input.userId, input.conversationId, input.after, input.limit + 1,input.projectId??null]);
  const first = rows[0];
  if (!first) return { kind: "NOT_FOUND" } as const;
  const scanned = rows.flatMap(({ latestSeq: _, ...row }) => row.eventSeq === null ? [] : [row]).slice(0, input.limit);
  const lastSeq = scanned.at(-1)?.eventSeq ?? input.after;
  if (input.after > first.latestSeq || (rows.length <= input.limit && lastSeq < first.latestSeq) ||
      scanned.some((event, index) => event.eventSeq !== input.after + index + 1)) {
    return { kind: "RESYNC" } as const;
  }
  const events=scanned.filter(row=>row.visible===true).map(({visible:_,...row})=>row);
  return { kind: "PAGE", events, after: lastSeq, hasMore: rows.length > input.limit } as const;
}


