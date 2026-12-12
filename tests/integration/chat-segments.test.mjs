import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import process from "node:process";
import { test } from "node:test";
import { commitInlineSegment, readChatSegments } from "../../src/server/chat/segments.ts";

const require = createRequire(import.meta.url);
const { Pool } = require(process.env.AION_TEST_PG_PACKAGE ?? "pg");
assert.match(process.env.PGPASSWORD ?? "", /^[0-9a-f]{48}$/);

test("an ordered verified segment page resumes without exposing another account or generation", async () => {
  const pool = new Pool({ host: "127.0.0.1", port: 55472, database: "aion_local_test",
    user: "postgres", password: process.env.PGPASSWORD });
  try {
    await pool.query(await readFile(new URL("../../db/migrations/0000_sleepy_dagger.sql", import.meta.url), "utf8"));
    await pool.query(await readFile(new URL("../../db/migrations/0001_conversation_events.sql", import.meta.url), "utf8"));
    const { rows: [owner, other] } = await pool.query(`
      INSERT INTO users(google_issuer,google_sub,display_name,status)
      VALUES ('fixture','x','X','ACTIVE'),('fixture','y','Y','ACTIVE') RETURNING id
    `);
    const { rows: [conv] } = await pool.query("INSERT INTO conversations(user_id,kind) VALUES($1,'MAIN') RETURNING id", [owner.id]);
    const { rows: [msg] } = await pool.query(`
      INSERT INTO messages(user_id,conversation_id,role,status,seq,generation_id)
      VALUES($1,$2,'ASSISTANT','STREAMING',1,'fixture-g1') RETURNING id
    `, [owner.id, conv.id]);
    const add = (no, text, ref = null) => pool.query(`
      INSERT INTO message_segments(user_id,message_id,segment_no,content_text,sha256,content_ref)
      VALUES($1,$2,$3,$4,$5,$6)
    `, [owner.id, msg.id, no, text, createHash("sha256").update(text).digest("hex"), ref]);
    const view = (overrides = {}, readPrivate) => readChatSegments(pool, {
      userId: owner.id, messageId: msg.id, generationId: "fixture-g1", after: 0, limit: 1, ...overrides,
    }, readPrivate);
    assert.equal((await view()).status, "STREAMING");
    const client = await pool.connect();
    try {
      const segment = { userId: owner.id, conversationId: conv.id, messageId: msg.id, generationId: "fixture-g1" };
      await client.query("BEGIN");
      assert.equal((await commitInlineSegment(client, { ...segment, segmentNo: 1, text: "Olá" })).kind, "COMMITTED");
      await client.query("ROLLBACK");
      assert.equal((await view()).segments.length, 0);
      assert.equal((await pool.query("SELECT * FROM conversation_events")).rowCount, 0);
      await client.query("BEGIN");
      assert.equal((await commitInlineSegment(client, { ...segment, segmentNo: 1, text: "Olá" })).kind, "COMMITTED");
      assert.equal((await commitInlineSegment(client, { ...segment, segmentNo: 1, text: "Olá" })).kind, "REPLAY");
      assert.equal((await commitInlineSegment(client, { ...segment, segmentNo: 2, text: " Mundo" })).kind, "COMMITTED");
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    const events = await pool.query("SELECT event_type, entity_version FROM conversation_events ORDER BY event_seq");
    assert.deepEqual(events.rows.map(row => [row.event_type, row.entity_version]),
      [["SEGMENT_COMMITTED", 2], ["SEGMENT_COMMITTED", 3]]);
    const first = await view();
    assert.equal(first.status, "STREAMING");
    assert.equal(first.segments[0].bytes, 4);
    assert.equal(first.hasMore, true);
    assert.equal((await view({ after: first.after })).segments[0].text, " Mundo");
    assert.deepEqual(await view({ userId: other.id }), { kind: "NOT_FOUND" });
    assert.deepEqual(await view({ generationId: "not-the-current-generation" }), { kind: "SCOPE_CHANGED" });
    assert.deepEqual(await view({ limit: 0 }), { kind: "INVALID_PAGE" });
    await add(4, "not contiguous");
    assert.deepEqual(await view({ after: 2 }), { kind: "INTEGRITY_UNAVAILABLE" });
    await add(3, "not verified by object reader", "internal-fixture-key");
    assert.deepEqual(await view({ after: 2 }), { kind: "INTEGRITY_UNAVAILABLE" });
    await pool.query("UPDATE message_segments SET content_text=NULL WHERE message_id=$1 AND segment_no=3", [msg.id]);
    const getPrivate = async scope => {
      assert.equal(scope.userId, owner.id);
      assert.equal(scope.reference, "internal-fixture-key");
      return new TextEncoder().encode("not verified by object reader");
    };
    assert.equal((await view({ after: 2 }, getPrivate)).segments[0].text, "not verified by object reader");
    assert.deepEqual(await view({ after: 2 }, async () => new Uint8Array([0xff])),
      { kind: "INTEGRITY_UNAVAILABLE" });
    assert.deepEqual(await view({ userId: other.id }, async () => assert.fail("unauthorized fetch")),
      { kind: "NOT_FOUND" });
    await pool.query("UPDATE message_segments SET content_text='changed' WHERE message_id=$1 AND segment_no=2", [msg.id]);
    assert.deepEqual(await view({ after: 1 }), { kind: "INTEGRITY_UNAVAILABLE" });
  } finally {
    await pool.end();
  }
});
