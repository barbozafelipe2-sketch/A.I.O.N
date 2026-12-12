import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import process from "node:process";
import { test } from "node:test";
import { makeChatAdmission } from "../../src/server/chat/admission.ts";
import { makeChatHistory } from "../../src/server/chat/history.ts";
import { claimLocalChat, finishLocalChat } from "../../src/server/chat/local-dispatch.ts";

const require = createRequire(import.meta.url);
const { Pool } = require(process.env.AION_TEST_PG_PACKAGE ?? "pg");
const { build } = require(process.env.AION_TEST_ESBUILD_PACKAGE ?? "esbuild");
const { chromium } = require(process.env.AION_TEST_PLAYWRIGHT_PACKAGE ?? "playwright");
assert.match(process.env.PGPASSWORD ?? "", /^[0-9a-f]{48}$/);

test("browser restores 202 pending work, then sees the independently persisted reply", async () => {
  const pool = new Pool({ host: "127.0.0.1", port: 55472, user: "postgres",
    password: process.env.PGPASSWORD, database: "aion_local_test" });
  let server, browser;
  try {
    await pool.query(await readFile(new URL("../../db/migrations/0000_sleepy_dagger.sql", import.meta.url), "utf8"));
    await pool.query(await readFile(new URL("../../db/migrations/0001_conversation_events.sql", import.meta.url), "utf8"));
    const { rows: [owner] } = await pool.query(`
      INSERT INTO users (google_issuer, google_sub, display_name, status)
      VALUES ('fixture', 'owner', 'Owner fixture', 'ACTIVE') RETURNING id
    `);
    let loseNextReceipt = true;
    const authenticate = async () => ({ userId: owner.id, csrfValid: true });
    const accept = makeChatAdmission({ pool, authenticate });
    const history = makeChatHistory({ db: pool, authenticate, cursorKey: randomBytes(32) });
    const bundle = await build({
      entryPoints: ["tests/integration/fixtures/local-chat-entry.mjs"], bundle: true,
      jsx: "automatic", write: false, nodePaths: process.env.AION_TEST_REACT_MODULES
        ? [process.env.AION_TEST_REACT_MODULES] : [],
    });
    server = createServer(async (req, res) => {
      try {
        if (req.url === "/") {
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end('<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>A.I.O.N. teste</title><div id="root"></div><script src="/preview.js"></script></html>');
        } else if (req.url === "/preview.js") {
          res.setHeader("content-type", "text/javascript");
          res.end(bundle.outputFiles[0].contents);
        } else if (req.url === "/api/v1/chat/messages") {
          const body = [];
          if (req.method === "POST") for await (const chunk of req) body.push(chunk);
          const response = await (req.method === "POST" ? accept : history)(new Request("http://localhost/api/v1/chat/messages", {
            method: req.method, headers: req.headers, ...(req.method === "POST" ? {
              body: Buffer.concat(body),
            } : {}),
          }));
          if (req.method === "POST" && response.ok && loseNextReceipt) {
            loseNextReceipt = false;
            res.writeHead(503).end();
          } else {
            res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
          }
        } else res.writeHead(404).end();
      } catch {
        res.writeHead(500).end();
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const field = page.getByRole("textbox", { name: "Mensagem" });
    await field.fill("Primeiro turno");
    await page.getByRole("button", { name: "Enviar" }).click();
    await page.getByRole("alert").waitFor();
    assert.equal(await field.inputValue(), "Primeiro turno");
    await page.getByRole("button", { name: "Tentar novamente" }).click();
    await page.getByText("Recebida · na fila", { exact: true }).waitFor();
    assert.equal(await page.getByRole("listitem").count(), 1);
    await page.reload();
    await page.getByText("Recebida · na fila", { exact: true }).waitFor();
    const { rows: [task] } = await pool.query("SELECT id FROM tasks WHERE user_id=$1 AND status='QUEUED'", [owner.id]);
    const lease = await claimLocalChat(pool, owner.id, task.id, "fixture-browser");
    assert.ok(lease);
    assert.equal((await finishLocalChat(pool, lease)).kind, "COMPLETED");
    await page.getByRole("button", { name: "Recarregar histórico" }).click();
    await page.getByText("[Teste local] Tarefa de chat concluída.", { exact: false }).waitFor();
    assert.equal(await page.getByText("Recebida · na fila", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("listitem").count(), 2);
    await field.fill("Segundo turno");
    await page.getByRole("button", { name: "Enviar" }).click();
    await page.getByText("Recebida · na fila", { exact: true }).waitFor();
    assert.equal(await page.getByRole("listitem").count(), 3);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM conversations WHERE user_id=$1", [owner.id])).rows[0].count, 1);
  } finally {
    await browser?.close();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    await pool.end();
  }
});
