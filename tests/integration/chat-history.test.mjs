import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import process from "node:process";
import { test } from "node:test";
import { makeChatAdmission } from "../../src/server/chat/admission.ts";
import { makeChatHistory } from "../../src/server/chat/history.ts";

const require = createRequire(import.meta.url);
const { Pool } = require(process.env.AION_TEST_PG_PACKAGE ?? "pg");
assert.match(process.env.PGPASSWORD ?? "", /^[0-9a-f]{48}$/);

test("history restores genuine pending admissions in stable owner-scoped pages", async () => {
  const pool = new Pool({ host: "127.0.0.1", port: 55472, database: "aion_local_test",
    user: "postgres", password: process.env.PGPASSWORD });
  try {
    await pool.query(await readFile(new URL("../../db/migrations/0000_sleepy_dagger.sql", import.meta.url), "utf8"));
    await pool.query(await readFile(new URL("../../db/migrations/0001_conversation_events.sql", import.meta.url), "utf8"));
    const { rows: [first, second] } = await pool.query(`
      INSERT INTO users(google_issuer,google_sub,display_name,status)
      VALUES ('fixture','a','First','ACTIVE'),('fixture','b','Second','ACTIVE') RETURNING id
    `);
    const authenticate = async req => {
      const name = req.headers.get("x-fixture-user");
      return name === "first" || name === "second" ? { userId: name === "first" ? first.id : second.id, csrfValid: true } : null;
    };
    const send = makeChatAdmission({ pool, authenticate });
    const cursorKey = randomBytes(32);
    const open = () => makeChatHistory({ db: pool, cursorKey, authenticate });
    const get = (query = "", user = "first") => open()(new Request("http://localhost/api/v1/chat/messages" + query, {
      headers: { "x-fixture-user": user },
    }));
    const post = async (text, user = "first") => {
      const res = await send(new Request("http://localhost/api/v1/chat/messages", { method: "POST", headers: {
        "content-type": "application/json", "x-fixture-user": user,
      }, body: JSON.stringify({ clientMessageId: randomUUID(), text }) }));
      assert.equal(res.status, 202);
      return res.json();
    };
    assert.equal((await get("", "none")).status, 401);
    assert.deepEqual(await (await get()).json(), { conversationId: null, messages: [], nextCursor: null });
    const r1 = await post("one");
    const r2 = await post("two");
    const r3 = await post("x".repeat(4_001));
    await post("not shared", "second");

    const top = await (await get("?limit=2")).json();
    assert.deepEqual(top.messages.map(m => [m.id, m.status, m.role]), [
      [r2.messageId, "RECEIVED", "USER"], [r3.messageId, "RECEIVED", "USER"],
    ]);
    assert.equal(top.messages[1].contentText, null);
    assert.equal(top.messages[1].contentDeferred, true);
    assert.equal(top.messages[1].preview.length, 240);
    assert.equal(Object.hasOwn(top, "eventCursor"), false);
    const page = "?cursor=" + top.nextCursor;
    const fourth = await post("fourth");
    const older = await (await get(page)).json();
    assert.deepEqual(older.messages.map(m => m.id), [r1.messageId]);
    assert.equal(older.nextCursor, null);
    assert.equal((await (await get()).json()).messages.at(-1).id, fourth.messageId);
    assert.equal((await get(page, "second")).status, 400);
    assert.equal((await get(page + "x")).status, 400);
    assert.equal((await get("?limit=51")).status, 400);
    assert.deepEqual((await (await get("", "second")).json()).messages.map(m => m.contentText), ["not shared"]);
  } finally {
    await pool.end();
  }
});
