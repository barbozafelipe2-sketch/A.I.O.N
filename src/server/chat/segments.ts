import { createHash } from "node:crypto";
import { appendConversationEvent, lockConversation } from "./events.js";

type Row = {
  generation_id: string;
  status: "STREAMING" | "COMPLETE" | "PARTIAL" | "ERROR";
  segment_no: number | null;
  content_text: string | null;
  content_ref: string | null;
  sha256: string | null;
};

type Db = { query<T>(sql: string, parameters: unknown[]): Promise<{ rows: T[] }> };
type PrivateSegmentReader = (input: {
  userId: string; messageId: string; generationId: string; segmentNo: number; reference: string;
}) => Promise<Uint8Array | null>;

type Outcome =
  | { kind: "NOT_FOUND" | "SCOPE_CHANGED" | "INTEGRITY_UNAVAILABLE" | "INVALID_PAGE" }
  | {
      kind: "PAGE";
      generationId: string;
      status: Row["status"];
      segments: readonly { segmentNo: number; text: string; sha256: string; bytes: number }[];
      after: number;
      hasMore: boolean;
    };

// Read-only candidate. userId must come from verified session, never the body.
export async function readChatSegments(
  db: Db, input: { userId: string; messageId: string; generationId: string; after: number; limit: number; projectId?:string|null },
  readPrivate?: PrivateSegmentReader,
): Promise<Outcome> {
  if (!Number.isSafeInteger(input.after) || input.after < 0 || input.after > 2_147_483_647 ||
      !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 64) {
    return { kind: "INVALID_PAGE" };
  }
  const { rows } = await db.query<Row>(`
    SELECT m.generation_id,m.status,s.segment_no,s.content_text,s.content_ref,s.sha256
    FROM messages m
    LEFT JOIN LATERAL (
      SELECT segment_no,content_text,content_ref,sha256 FROM message_segments
      WHERE user_id=m.user_id AND message_id=m.id AND segment_no>$3
      ORDER BY segment_no LIMIT $4
    ) s ON true
    WHERE m.user_id=$1 AND m.id=$2 AND m.project_id IS NOT DISTINCT FROM $5::uuid AND (m.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=m.user_id AND p.id=m.project_id AND p.status='ACTIVE')) AND m.role='ASSISTANT' AND m.generation_id IS NOT NULL
      AND m.status IN ('STREAMING','COMPLETE','PARTIAL','ERROR')
  `, [input.userId, input.messageId, input.after, input.limit + 1,input.projectId??null]);
  const first = rows[0];
  if (!first) return { kind: "NOT_FOUND" };
  if (first.generation_id !== input.generationId) return { kind: "SCOPE_CHANGED" };
  const segments: { segmentNo: number; text: string; sha256: string; bytes: number }[] = [];
  let after = input.after;
  for (const row of rows.slice(0, input.limit)) {
    if (row.segment_no === null) break;
    if (row.segment_no !== after + 1 || (row.content_ref === null) === (row.content_text === null) ||
        row.sha256 === null) return { kind: "INTEGRITY_UNAVAILABLE" };
    let text = row.content_text;
    if (row.content_ref !== null && readPrivate) {
      try {
        const bytes = await readPrivate({ userId: input.userId, messageId: input.messageId,
          generationId: input.generationId, segmentNo: row.segment_no, reference: row.content_ref });
        if (bytes) text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        return { kind: "INTEGRITY_UNAVAILABLE" };
      }
    }
    if (text === null || createHash("sha256").update(text, "utf8").digest("hex") !== row.sha256) {
      return { kind: "INTEGRITY_UNAVAILABLE" };
    }
    after = row.segment_no;
    segments.push({ segmentNo: row.segment_no, text, sha256: row.sha256,
      bytes: Buffer.byteLength(text, "utf8") });
  }
  return { kind: "PAGE", generationId: first.generation_id, status: first.status, segments, after,
    hasMore: rows.length > input.limit };
}

/** Accept a committed inline segment from the executor's existing fenced transaction. */
export async function commitInlineSegment(db: Db, input: {
  userId: string; conversationId: string; messageId: string;
  generationId: string; segmentNo: number; text: string; projectId?:string|null;
}) {
  const { userId, conversationId, messageId, generationId, segmentNo, text } = input;
  if (!Number.isSafeInteger(segmentNo) || segmentNo < 1 || segmentNo > 2_147_483_647 ||
      !text || text.includes(String.fromCharCode(0))) return { kind: "INVALID_SEGMENT" } as const;
  if (!await lockConversation(db, userId, conversationId)) return { kind: "NOT_FOUND" } as const;
  const { rows: [message] } = await db.query<{ version: number }>(`
    SELECT version FROM messages WHERE user_id=$1 AND conversation_id=$2 AND id=$3
      AND project_id IS NOT DISTINCT FROM $5::uuid AND role='ASSISTANT' AND generation_id=$4 AND status='STREAMING' FOR UPDATE
  `, [userId, conversationId, messageId, generationId,input.projectId??null]);
  if (!message) return { kind: "NOT_FOUND" } as const;
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  const { rows: [previous] } = await db.query<{ segment_no: number; sha256: string }>(`
    SELECT segment_no,sha256 FROM message_segments WHERE user_id=$1 AND message_id=$2
    ORDER BY segment_no DESC LIMIT 1
  `, [userId, messageId]);
  if (previous?.segment_no === segmentNo && previous.sha256 === sha256) return { kind: "REPLAY" } as const;
  if ((previous?.segment_no ?? 0) + 1 !== segmentNo) return { kind: "CONFLICT" } as const;
  await db.query(`
    INSERT INTO message_segments(user_id,message_id,segment_no,content_text,sha256)
    VALUES ($1,$2,$3,$4,$5)
  `, [userId, messageId, segmentNo, text, sha256]);
  const { rows: [updated] } = await db.query<{ version: number }>(`
    UPDATE messages SET version=version+1,updated_at=clock_timestamp()
    WHERE user_id=$1 AND conversation_id=$2 AND id=$3 RETURNING version
  `, [userId, conversationId, messageId]);
  if (!updated) throw new Error("Missing segment projection");
  await appendConversationEvent(db, { userId, conversationId, entityId: messageId,
    entityVersion: updated.version, eventType: "SEGMENT_COMMITTED" });
  return { kind: "COMMITTED" } as const;
}
