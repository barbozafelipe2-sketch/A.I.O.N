import { randomUUID } from "node:crypto";

/** F02 local probe only. Not a Netlify function, paid provider or session bypass. */
interface Turn {
  id: string;
  role: "USER" | "ASSISTANT";
  text: string;
  seq: number;
}

interface Client {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  release(): void;
}

interface Pool {
  connect(): Promise<Client>;
}

interface FixtureSession {
  userId: string;
  csrfValid: boolean;
}

class InputError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

const mainConversation = `
  SELECT id FROM conversations WHERE user_id = $1 AND kind = 'MAIN'
`;

async function history(client: Client, userId: string, conversationId: string) {
  const { rows } = await client.query<Turn>(`
    SELECT id, role, content_text AS text, seq FROM messages
    WHERE user_id = $1 AND conversation_id = $2 AND status = 'COMPLETE'
      AND role IN ('USER', 'ASSISTANT') AND content_text IS NOT NULL
    ORDER BY seq DESC LIMIT 40
  `, [userId, conversationId]);
  return rows.reverse();
}

async function readInput(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    throw new InputError(400, "SCHEMA_INVALID");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new InputError(400, "SCHEMA_INVALID");
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let raw = "";
  let value: unknown;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 24_000) {
        await reader.cancel().catch(() => undefined);
        throw new InputError(413, "PAYLOAD_TOO_LARGE");
      }
      raw += decoder.decode(part.value, { stream: true });
    }
    value = JSON.parse(raw + decoder.decode()) as unknown;
  } catch (err) {
    if (err instanceof InputError) throw err;
    throw new InputError(400, "SCHEMA_INVALID");
  } finally {
    reader.releaseLock();
  }
  if (typeof value !== "object" || value === null ||
      Object.keys(value).length !== 2 || !("text" in value) || !("clientRequestId" in value) ||
      typeof value.text !== "string" || !value.text.trim() || value.text.length > 4_000 ||
      typeof value.clientRequestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value.clientRequestId)) {
    throw new InputError(400, "SCHEMA_INVALID");
  }
  return { text: value.text.trim(), clientRequestId: value.clientRequestId };
}

export function makeLocalChatProbe(deps: {
  pool: Pool;
  /** Fixture authentication; the deployed Google login is untouched. */
  authenticateFixture(request: Request): Promise<FixtureSession | null>;
  /** Synchronous, deterministic local simulation. No network or external effects. */
  simulate(input: { text: string; recent: readonly Turn[] }): string;
}) {
  return async (request: Request) => {
    const requestId = randomUUID();
    const respond = (status: number, body: object) => Response.json({ ...body, requestId }, {
      status,
      headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
    });
    const fail = (status: number, code: string) => respond(status, {
      error: { code, message: "Local chat request could not be completed.", retryable: status === 503 },
    });

    let client: Client | undefined;
    let inTransaction = false;
    try {
      const method = request.method;
      if (method !== "GET" && method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const session = await deps.authenticateFixture(request);
      if (!session) return fail(401, "UNAUTHENTICATED");
      if (method === "POST" && !session.csrfValid) return fail(403, "CSRF_INVALID");
      const userId = session.userId;

      if (method === "GET") {
        client = await deps.pool.connect();
        const { rows: [conversation] } = await client.query<{ id: string }>(mainConversation, [userId]);
        return respond(200, { data: {
          conversationId: conversation?.id ?? null,
          messages: conversation ? await history(client, userId, conversation.id) : [],
        } });
      }

      const input = await readInput(request);
      client = await deps.pool.connect();
      await client.query("BEGIN");
      inTransaction = true;
      await client.query(`
        INSERT INTO conversations (user_id, kind) VALUES ($1, 'MAIN')
        ON CONFLICT (user_id) WHERE kind = 'MAIN' DO NOTHING
      `, [userId]);
      const { rows: [conversation] } = await client.query<{ id: string }>(
        mainConversation + " FOR UPDATE", [userId],
      );
      if (!conversation) throw new Error("missing main conversation");
      const conversationId = conversation.id;
      const { rows: [previous] } = await client.query<{
        userMessageId: string; assistantMessageId: string | null; input: string | null; answer: string | null;
      }>(`
        SELECT u.id AS "userMessageId", a.id AS "assistantMessageId",
               u.content_text AS input, a.content_text AS answer
        FROM messages u
        LEFT JOIN messages a ON a.user_id = u.user_id AND a.conversation_id = u.conversation_id
          AND a.reply_to_id = u.id AND a.role = 'ASSISTANT' AND a.status = 'COMPLETE'
        WHERE u.user_id = $1 AND u.conversation_id = $2 AND u.client_message_id = $3 AND u.role = 'USER'
      `, [userId, conversationId, input.clientRequestId]);

      let result;
      if (previous) {
        if (previous.input !== input.text) throw new InputError(409, "CONFLICT");
        if (!previous.assistantMessageId || previous.answer === null) {
          throw new Error("existing request has no confirmed reply");
        }
        result = { conversationId, userMessageId: previous.userMessageId,
          assistantMessageId: previous.assistantMessageId, answer: previous.answer };
      } else {
        const recent = await history(client, userId, conversationId);
        const answer = deps.simulate({ text: input.text, recent });
        if (typeof answer !== "string" || !answer.trim() || answer.length > 4_000) {
          throw new Error("invalid simulated response");
        }
        const { rows: [sequence] } = await client.query<{ last: number }>(`
          SELECT COALESCE(MAX(seq), 0) AS last FROM messages
          WHERE user_id = $1 AND conversation_id = $2
        `, [userId, conversationId]);
        if (!sequence) throw new Error("missing message sequence");
        const userMessageId = randomUUID();
        const assistantMessageId = randomUUID();
        await client.query(`
          INSERT INTO messages
            (id, user_id, conversation_id, role, content_text, client_message_id, reply_to_id, status, seq)
          VALUES ($1, $2, $3, 'USER', $4, $5, NULL, 'COMPLETE', $6),
                 ($7, $2, $3, 'ASSISTANT', $8, NULL, $1, 'COMPLETE', $9)
        `, [userMessageId, userId, conversationId, input.text, input.clientRequestId,
          sequence.last + 1, assistantMessageId, answer, sequence.last + 2]);
        await client.query(`
          UPDATE conversations SET updated_at = now(), version = version + 1
          WHERE user_id = $1 AND id = $2
        `, [userId, conversationId]);
        result = { conversationId, userMessageId, assistantMessageId, answer };
      }
      await client.query("COMMIT");
      inTransaction = false;
      return respond(200, { data: result });
    } catch (err) {
      if (inTransaction) await client?.query("ROLLBACK").catch(() => undefined);
      return err instanceof InputError ? fail(err.status, err.code) : fail(503, "DEPENDENCY_UNAVAILABLE");
    } finally {
      client?.release();
    }
  };
}
