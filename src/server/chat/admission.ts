import { appendConversationEvent } from "./events.js";
import { createHash } from "node:crypto";

interface DbClient {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  release(): void;
}
interface AdmissionDependencies {
  pool: { connect(): Promise<DbClient> };
  allowStoredText?: boolean;
  authenticate(request: Request): Promise<{ userId: string; csrfValid: boolean } | null>;
}
interface Receipt {
  messageId: string;
  taskId: string;
  seq: number;
  status: "QUEUED";
  acceptedAt: string;
}

const route = "POST /api/v1/chat/messages";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const allowed = new Set(["text", "clientMessageId", "attachmentIds", "contentRef", "projectId", "replyToId"]);

class AdmissionError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

async function readRequest(request: Request, allowStoredText: boolean) {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new AdmissionError(415, "EXPECTED_JSON");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new AdmissionError(400, "INVALID_MESSAGE");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let raw = "";
  let size = 0;
  let body: unknown;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 24_000) {
        await reader.cancel().catch(() => undefined);
        throw new AdmissionError(413, "USE_UPLOAD_OR_PARTS");
      }
      raw += decoder.decode(chunk.value, { stream: true });
    }
    body = JSON.parse(raw + decoder.decode()) as unknown;
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
    throw new AdmissionError(400, "INVALID_MESSAGE");
  } finally {
    reader.releaseLock();
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new AdmissionError(400, "INVALID_MESSAGE");
  const value = body as Record<string, unknown>;
  if (Object.keys(value).some(key => !allowed.has(key)) ||
      typeof value.clientMessageId !== "string" || !uuid.test(value.clientMessageId)) {
    throw new AdmissionError(400, "INVALID_MESSAGE");
  }
  if ((value.contentRef !== undefined && (!allowStoredText || typeof value.contentRef !== "string" || !uuid.test(value.contentRef))) || value.projectId !== undefined || value.replyToId !== undefined ||
      (value.attachmentIds !== undefined && !(Array.isArray(value.attachmentIds) && value.attachmentIds.length === 0))) {
    throw new AdmissionError(422, "REFERENCES_NOT_SUPPORTED");
  }
  const contentRef = typeof value.contentRef === "string" ? value.contentRef.toLowerCase() : null;
  if (contentRef ? value.text !== undefined : (typeof value.text !== "string" || !value.text.trim() || value.text.includes(String.fromCharCode(0)))) {
    throw new AdmissionError(400, "INVALID_MESSAGE");
  }
  return { clientMessageId: value.clientMessageId.toLowerCase(), text: typeof value.text === "string" ? value.text : null, contentRef };
}

async function accept(client: DbClient, userId: string, input: Awaited<ReturnType<typeof readRequest>>): Promise<Receipt> {
  const { clientMessageId, text, contentRef } = input;
  const hash = createHash("sha256").update(JSON.stringify([text, [], contentRef, null, null])).digest("hex");
  await client.query("BEGIN");
  try {
    await client.query(`
      INSERT INTO conversations(user_id, kind) VALUES ($1,'MAIN')
      ON CONFLICT (user_id) WHERE kind = 'MAIN' DO NOTHING
    `, [userId]);
    const { rows: [conversation] } = await client.query<{ id: string }>(`
      SELECT id FROM conversations WHERE user_id=$1 AND kind='MAIN' FOR UPDATE
    `, [userId]);
    if (!conversation) throw new Error("Missing main conversation");
    const { rows: [previous] } = await client.query<{ payload_hash: string; response_ref: string | null }>(`
      SELECT payload_hash, response_ref FROM api_idempotency
      WHERE user_id=$1 AND route_key=$2 AND request_id=$3
    `, [userId, route, clientMessageId]);
    if (previous) {
      if (previous.payload_hash !== hash) throw new AdmissionError(409, "IDEMPOTENCY_CONFLICT");
      if (!previous.response_ref) throw new Error("Missing admission receipt");
      const receipt = JSON.parse(previous.response_ref) as Receipt;
      await client.query("COMMIT");
      return receipt;
    }
    if (contentRef) {
      const { rows: [owned] } = await client.query(
        "SELECT a.id FROM artifacts a JOIN uploads u ON u.user_id=a.user_id AND u.artifact_id=a.id JOIN artifact_versions v ON v.user_id=a.user_id AND v.artifact_id=a.id AND v.id=a.current_version_id WHERE a.user_id=$1 AND a.id=$2 AND a.status='READY' AND u.status='READY' AND u.purpose='CHAT_TEXT' AND v.status='READY' AND v.storage_key='manifest:'||u.id::text",
        [userId, contentRef]);
      if (!owned) throw new AdmissionError(404, "CONTENT_NOT_FOUND");
    }
    const { rows: [message] } = await client.query<{ id: string; seq: number; created_at: Date }>(`
      INSERT INTO messages(user_id,conversation_id,client_message_id,role,content_text,content_ref,status,seq)
      SELECT $1,$2,$3,'USER',$4,$5,'RECEIVED',COALESCE(MAX(seq),0)+1
      FROM messages WHERE user_id=$1 AND conversation_id=$2
      RETURNING id,seq,created_at
    `, [userId, conversation.id, clientMessageId, text, contentRef]);
    if (!message) throw new Error("Missing message");
    const snapshot = { schemaVersion: 1, conversationId: conversation.id, throughSeq: message.seq };
    const { rows: [task] } = await client.query<{ id: string }>(`
      INSERT INTO tasks(user_id,conversation_id,kind,title,objective,acceptance,status,source_message_id,request_hash)
      VALUES ($1,$2,'CHAT','Chat response','Answer accepted turn',$3::jsonb,'QUEUED',$4,$5)
      RETURNING id
    `, [userId, conversation.id, JSON.stringify(snapshot), message.id, hash]);
    if (!task) throw new Error("Missing task");
    const receipt: Receipt = { messageId: message.id, taskId: task.id, seq: message.seq,
      status: "QUEUED", acceptedAt: message.created_at.toISOString() };
    await client.query(`
      INSERT INTO outbox(user_id,event_type,aggregate_id,event_key,payload)
      VALUES ($1,'CHAT_ACCEPTED',$2,$3,$4::jsonb)
    `, [userId, task.id, "CHAT_ACCEPTED:" + task.id, JSON.stringify({ ...receipt, conversationId: conversation.id })]);
    await appendConversationEvent(client, { userId, conversationId: conversation.id,
      eventType: "MESSAGE_RECEIVED", entityId: message.id, entityVersion: 1 });
    await appendConversationEvent(client, { userId, conversationId: conversation.id,
      eventType: "TASK_QUEUED", entityId: task.id, entityVersion: 1 });
    await client.query(`
      INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,response_ref,status)
      VALUES ($1,$2,$3,$4,$5,'COMPLETE')
    `, [userId, route, clientMessageId, hash, JSON.stringify(receipt)]);
    await client.query("COMMIT");
    return receipt;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Candidate handler only. No route registration, dispatch or model execution.
export function makeChatAdmission(deps: AdmissionDependencies) {
  const response = (value: object, status: number) => Response.json(value, {
    status, headers: { "cache-control": "no-store" },
  });
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return response({ code: "METHOD_NOT_ALLOWED" }, 405);
    try {
      const principal = await deps.authenticate(request);
      if (!principal) return response({ code: "UNAUTHENTICATED" }, 401);
      if (!principal.csrfValid) return response({ code: "FORBIDDEN" }, 403);
      const input = await readRequest(request, deps.allowStoredText === true);
      const client = await deps.pool.connect();
      try {
        return response(await accept(client, principal.userId, input), 202);
      } finally {
        client.release();
      }
    } catch (error) {
      if (error instanceof AdmissionError) return response({ code: error.code }, error.status);
      return response({ code: "ADMISSION_UNAVAILABLE" }, 503);
    }
  };
}
