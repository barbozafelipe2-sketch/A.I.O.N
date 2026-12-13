import assert from "node:assert/strict";
import { createRequire } from "node:module";
import process from "node:process";
import { test } from "node:test";
import { preview } from "vite";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.AION_TEST_PLAYWRIGHT_PACKAGE ?? "playwright");

test("login recovers from a malformed session result without changing pages or submitting credentials", async () => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 0 }, configFile: "vite.config.ts" });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    let reads = 0;
    await page.route("**/api/session", route => ++reads === 1
      ? route.fulfill({ status: 200, json: { data: {} } })
      : route.fulfill({ status: 401, json: {} }));
    await page.goto("http://127.0.0.1:" + server.httpServer.address().port);
    await page.getByRole("status").filter({ hasText: "Não consegui verificar sua sessão" }).waitFor();
    assert.equal(await page.getByRole("link", { name: "Entrar com Google" }).count(), 0);
    await page.getByRole("button", { name: "Tentar de novo" }).click();
    const signIn = page.getByRole("link", { name: "Entrar com Google" });
    await signIn.waitFor();
    assert.equal(await signIn.getAttribute("href"), "/api/auth/google/start");
    assert.equal(reads, 2);
  } finally {
    try { await browser?.close(); } finally { await new Promise(resolve => server.httpServer.close(resolve)); }
  }
});
