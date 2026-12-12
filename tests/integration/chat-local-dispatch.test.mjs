import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import process from "node:process";
import { test } from "node:test";
import { makeChatAdmission } from "../../src/server/chat/admission.ts";
import { readConversationEvents } from "../../src/server/chat/events.ts";
import { claimLocalChat, finishLocalChat } from "../../src/server/chat/local-dispatch.ts";

const require = createRequire(import.meta.url);
const { Pool } = require(process.env.AION_TEST_PG_PACKAGE ?? "pg");
assert.match(process.env.PGPASSWORD ?? "", /^[0-9a-f]{48}$/);

test("a queued chat survives loss of its first lease and produces exactly one reply and receipt", async () => {
  const conn = { host: "127.0.0.1", port: 55472, database: "aion_local_test", user: "postgres", password: process.env.PGPASSWORD };
  let pool = new Pool(conn);
  try {
    await pool.query(await readFile(new URL("../../db/migrations/0000_sleepy_dagger.sql", import.meta.url), "utf8"));
    await pool.query(await readFile(new URL("../../db/migrations/0001_conversation_events.sql", import.meta.url), "utf8"));
    const { rows: [owner] } = await pool.query(`
      INSERT INTO users(google_issuer,google_sub,display_name,status)
      VALUES ('fixture','owner','Fixture','ACTIVE') RETURNING id
    `);
    const send = makeChatAdmission({ pool, authenticate: async () => ({ userId: owner.id, csrfValid: true }) });
    const post = await send(new Request("http://localhost/api/v1/chat/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientMessageId: randomUUID(), text: "Prova de recuperação" }),
    }));
    assert.equal(post.status, 202);
    const { taskId, messageId } = await post.json();
    assert.equal(await claimLocalChat(pool, randomUUID(), taskId, "fixture-wrong-owner"), null);
    const options = await Promise.all(["fixture-one", "fixture-two"].map(w => claimLocalChat(pool, owner.id, taskId, w)));
    const claims = options.filter(Boolean);
    assert.equal(claims.length, 1);
    const old = claims[0];
    assert.equal(old.fence, 1);
    await pool.end();
    pool = new Pool(conn);
    // Advance only the disposable task's lease, standing in for a lost worker.
    await pool.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [taskId]);
    const current = await claimLocalChat(pool, owner.id, taskId, "fixture-reopened");
    assert.equal(current.fence, 2);
    assert.deepEqual(await finishLocalChat(pool, old), { kind: "STALE" });
    const results = await Promise.all([finishLocalChat(pool, current), finishLocalChat(pool, current)]);
    assert.deepEqual(results.map(x => x.kind).sort(), ["COMPLETED", "STALE"]);
    assert.equal(await claimLocalChat(pool, owner.id, taskId, "fixture-after"), null);
    const { rows: [conversation] } = await pool.query("SELECT id FROM conversations WHERE user_id=$1", [owner.id]);
    const scope = { userId: owner.id, conversationId: conversation.id };
    const first = await readConversationEvents(pool, { ...scope, after: 0, limit: 2 });
    assert.equal(first.kind, "PAGE");
    assert.deepEqual(first.events.map(event => event.eventType), ["MESSAGE_RECEIVED", "TASK_QUEUED"]);
    assert.equal(first.hasMore, true);
    const tail = await readConversationEvents(pool, { ...scope, after: first.after, limit: 10 });
    assert.equal(tail.kind, "PAGE");
    assert.deepEqual(tail.events.map(event => event.eventType), [
      "TASK_RUNNING", "TASK_RUNNING", "MESSAGE_COMPLETED", "TASK_COMPLETED",
    ]);
    assert.deepEqual(tail.events.map(event => event.eventSeq), [3, 4, 5, 6]);
    assert.equal(tail.hasMore, false);
    assert.deepEqual(await readConversationEvents(pool, { ...scope, userId: randomUUID(), after: 0, limit: 10 }),
      { kind: "NOT_FOUND" });
    await pool.query("DELETE FROM conversation_events WHERE conversation_id=$1 AND event_seq<=2", [conversation.id]);
    assert.deepEqual(await readConversationEvents(pool, { ...scope, after: 0, limit: 10 }), { kind: "RESYNC" });
    assert.deepEqual(await readConversationEvents(pool, { ...scope, after: 200, limit: 10 }), { kind: "RESYNC" });
    const eventKey = "CHAT_ACCEPTED:" + taskId;
    const { rows } = await pool.query(`
      SELECT t.result_ref,i.result_ref AS receipt,o.delivery_count,m.reply_to_id
      FROM tasks t JOIN inbox_receipts i ON i.user_id=t.user_id AND i.event_key=$2
      JOIN outbox o ON o.aggregate_id=t.id AND o.event_key=$2
      JOIN messages m ON m.user_id=t.user_id AND m.reply_to_id=t.source_message_id AND m.role='ASSISTANT'
      WHERE t.id=$1 AND t.status='COMPLETED'
    `, [taskId, eventKey]);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].result_ref, rows[0].receipt, rows[0].delivery_count, rows[0].reply_to_id],
      [results.find(x => x.kind === "COMPLETED").replyId, rows[0].result_ref, 1, messageId]);
  } finally {
    await pool.end();
  }
});
