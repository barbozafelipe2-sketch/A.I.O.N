import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import process from "node:process";
import { test } from "node:test";
import { makeChatAdmission } from "../../src/server/chat/admission.ts";

const require = createRequire(import.meta.url);
const { Pool } = require(process.env.AION_TEST_PG_PACKAGE ?? "pg");
assert.match(process.env.PGPASSWORD ?? "", /^[0-9a-f]{48}$/);

test("202 commits exactly one complete acceptance and never waits for a model", async () => {
  const pool = new Pool({ host: "127.0.0.1", port: 55472, database: "aion_local_test",
    user: "postgres", password: process.env.PGPASSWORD });
  try {
    await pool.query(await readFile(new URL("../../db/migrations/0000_sleepy_dagger.sql", import.meta.url), "utf8"));
    await pool.query(await readFile(new URL("../../db/migrations/0001_conversation_events.sql", import.meta.url), "utf8"));
    const { rows: [owner, other] } = await pool.query(`
      INSERT INTO users(google_issuer,google_sub,display_name,status)
      VALUES ('fixture','first','First','ACTIVE'),('fixture','second','Second','ACTIVE') RETURNING id
    `);
    const handler = makeChatAdmission({ pool, async authenticate(req) {
      const session = req.headers.get("x-fixture-session");
      if (session !== "first" && session !== "second") return null;
      return { userId: session === "first" ? owner.id : other.id, csrfValid: req.headers.get("x-fixture-csrf") === "yes" };
    } });
    const send = (id, body = {}, session = "first", csrf = "yes") => handler(new Request("http://localhost/api/v1/chat/messages", {
      method: "POST", headers: { "content-type": "application/json", "x-fixture-session": session, "x-fixture-csrf": csrf },
      body: JSON.stringify({ clientMessageId: id, text: "  texto original  ", ...body }),
    }));
    const id = randomUUID();
    assert.equal((await send(id, {}, "none")).status, 401);
    assert.equal((await send(id, {}, "first", "")).status, 403);
    assert.equal((await send(id, { userId: other.id })).status, 400);
    assert.equal((await send(id, { contentRef: randomUUID() })).status, 422);
    assert.equal((await send(id, { text: "x".repeat(25_000) })).status, 413);
    const attempts = await Promise.all([send(id), send(id.toUpperCase()), send(id, {}, "second")]);
    assert.deepEqual(attempts.map(x => x.status), [202, 202, 202]);
    const [first, replay, isolated] = await Promise.all(attempts.map(x => x.json()));
    assert.deepEqual(first, replay);
    assert.equal(first.status, "QUEUED");
    assert.notEqual(first.messageId, isolated.messageId);
    assert.equal((await send(id, { text: "texto original" })).status, 409);
    const { rows: [row] } = await pool.query(`
      SELECT m.role, m.status, m.content_text, t.status AS task_status, o.event_type, o.payload
      FROM messages m JOIN tasks t ON t.source_message_id=m.id JOIN outbox o ON o.aggregate_id=t.id
      WHERE m.id=$1 AND t.id=$2
    `, [first.messageId, first.taskId]);
    assert.deepEqual([row.role,row.status,row.content_text,row.task_status,row.event_type,row.payload.taskId],
      ["USER","RECEIVED","  texto original  ","QUEUED","CHAT_ACCEPTED",first.taskId]);
    await pool.query("ALTER TABLE outbox ADD CONSTRAINT test_fail_admission CHECK(event_type <> 'CHAT_ACCEPTED') NOT VALID");
    const interrupted = randomUUID();
    assert.equal((await send(interrupted)).status, 503);
    for (const table of ["messages", "tasks", "outbox", "api_idempotency", "conversations"]) {
      assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM " + table)).rows[0].n, 2);
    }
    await pool.query("ALTER TABLE outbox DROP CONSTRAINT test_fail_admission");
    const resumed = await send(interrupted);
    assert.equal(resumed.status, 202);
    assert.equal((await resumed.json()).seq, 2);
  } finally {
    await pool.end();
  }
});
