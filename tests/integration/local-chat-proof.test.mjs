import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import process from "node:process";
import { test } from "node:test";
import { makeLocalChatProbe } from "../../src/server/chat/local-vertical.ts";

const require = createRequire(import.meta.url);
const { Pool } = require(process.env.AION_TEST_PG_PACKAGE ?? "pg");
assert.match(process.env.PGPASSWORD ?? "", /^[0-9a-f]{48}$/);
const connection = {
  host: "127.0.0.1", port: 55472, user: "postgres",
  password: process.env.PGPASSWORD, database: "aion_local_test",
};
const endpoint = "http://localhost/api/v1/chat/local-proof";

test("local AION chat: admission, one durable reply, replay, restart and rollback", async () => {
  let pool = new Pool(connection);
  try {
    await pool.query(await readFile(new URL("../../db/migrations/0000_sleepy_dagger.sql", import.meta.url), "utf8"));
    await pool.query(await readFile(new URL("../../db/migrations/0001_conversation_events.sql", import.meta.url), "utf8"));
    const { rows: [owner, other] } = await pool.query(`
      INSERT INTO users (google_issuer, google_sub, display_name, status)
      VALUES ('fixture', 'a', 'Test owner', 'ACTIVE'), ('fixture', 'b', 'Test other', 'ACTIVE')
      RETURNING id
    `);
    let simulations = 0;
    const handler = () => makeLocalChatProbe({
      pool,
      async authenticateFixture(req) {
        const name = req.headers.get("x-fixture-session");
        const principal = name === "owner" ? owner : name === "other" ? other : null;
        return principal ? { userId: principal.id, csrfValid: req.headers.get("x-csrf-token") === "fixture-csrf" } : null;
      },
      simulate({ text, recent }) {
        simulations++;
        if (text === "falha local") throw new Error("simulação interrompida");
        return `Simulação: ${text}; contexto: ${recent.length}`;
      },
    });
    let chat = handler();
    function send(text, id, principal = "owner", csrf = "fixture-csrf", extra = {}) {
      return chat(new Request(endpoint, { method: "POST", headers: {
        "content-type": "application/json", "x-fixture-session": principal, "x-csrf-token": csrf,
      }, body: JSON.stringify({ text, clientRequestId: id, ...extra }) }));
    }
    function get(principal = "owner") {
      return chat(new Request(endpoint, { headers: { "x-fixture-session": principal } }));
    }

    assert.equal((await send("oi", "single", "")).status, 401);
    assert.equal((await send("oi", "single", "owner", "")).status, 403);
    assert.equal((await send("oi", "single", "owner", "fixture-csrf", { userId: other.id })).status, 400);
    assert.equal((await send("x".repeat(25_000), "single")).status, 413);
    assert.deepEqual((await (await get()).json()).data, { conversationId: null, messages: [] });
    assert.equal(simulations, 0);

    const two = await Promise.all([send("oi", "single"), send("oi", "single")]);
    assert.deepEqual(two.map(r => r.status), [200, 200]);
    const [first, replay] = await Promise.all(two.map(r => r.json()));
    assert.deepEqual(first.data, replay.data);
    assert.notEqual(first.requestId, replay.requestId);
    assert.equal(simulations, 1);
    assert.equal(first.data.answer, "Simulação: oi; contexto: 0");
    assert.equal((await send("texto diferente", "single")).status, 409);
    assert.equal((await send("falha local", "fail")).status, 503);
    assert.equal((await (await get()).json()).data.messages.length, 2);
    assert.equal((await (await get("other")).json()).data.messages.length, 0);

    await pool.end();
    pool = new Pool(connection);
    chat = handler();
    const reopened = (await (await get()).json()).data;
    assert.equal(reopened.conversationId, first.data.conversationId);
    assert.deepEqual(reopened.messages.map(m => [m.id, m.role, m.seq]), [
      [first.data.userMessageId, "USER", 1], [first.data.assistantMessageId, "ASSISTANT", 2],
    ]);
    const next = (await (await send("continua", "after-reopen")).json()).data;
    assert.equal(next.conversationId, first.data.conversationId);
    assert.equal(next.answer, "Simulação: continua; contexto: 2");
    const independent = (await (await send("outro", "single", "other")).json()).data;
    assert.notEqual(independent.conversationId, next.conversationId);
    assert.equal(independent.answer, "Simulação: outro; contexto: 0");
    assert.equal((await (await get()).json()).data.messages.length, 4);
  } finally {
    await pool.end();
  }
});
