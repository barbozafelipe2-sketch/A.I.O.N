/* global localStorage */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const enabled = process.env.AION_TEST_LIBRARY_BROWSER === "1";
const project = "87e16b18-bfbc-4ea6-b2e6-37609b916d6a";
const artifact = "15e995a9-b1b1-4b88-b308-b9b78139a6e4";
const longName = "Relatório-" + "Projeto-".repeat(14) + "final.pdf";
const fixture = (id, name, kind, projectId = null) => ({
  id, name, kind, projectId, mime: "application/octet-stream", sizeBytes: 42,
  sha256: "abc123", taskId: null, source: "produced", createdAt: "2026-12-17T12:00:00Z",
});

test("Library presents full names, loads pages on demand and isolates previews by project", { skip: !enabled, timeout: 35_000 }, async () => {
  const { chromium } = require(process.env.AION_TEST_PLAYWRIGHT_PACKAGE ?? "playwright");
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: [
    'import {createRoot} from "react-dom/client";',
    'import {LibraryPane} from "./src/features/library/LibraryPane";',
    'createRoot(document.getElementById("root")).render(<LibraryPane/>);',
  ].join("\n") }, outfile: "fixture.js", bundle: true, write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' } });
  const js = bundle.outputFiles.find(file => file.path.endsWith(".js")).contents;
  const css = bundle.outputFiles.find(file => file.path.endsWith(".css")).contents;
  const first = fixture(artifact, longName, "pdf");
  const second = fixture("7fe128f6-30be-4189-96a4-5fc4c9576ac6", "Notas.md", "md");
  const scoped = fixture("95cb8f75-2be9-4d82-b705-6b408e8505a6", "Escopo.docx", "docx", project);
  const operations = [];
  let previewWait;
  let secondPageShouldFail = true;
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1"), path = url.pathname;
    const json = (data, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ data }));
    if (path === "/") {
      res.setHeader("set-cookie", "fixture=allowed; Path=/; SameSite=Strict");
      res.end('<!doctype html><html lang="pt-BR"><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"><main id="root"></main><script defer src="/fixture.js"></script></html>');
      return;
    }
    if (path === "/fixture.js") { res.writeHead(200, { "content-type": "text/javascript" }).end(js); return; }
    if (path === "/fixture.css") { res.writeHead(200, { "content-type": "text/css" }).end(css); return; }
    operations.push(url.pathname + url.search);
    if (req.headers.cookie !== "fixture=allowed") { json({}, 401); return; }
    if (path === "/api/v1/projects") { json({ items: [{ id: project, name: "Projeto teste" }], nextCursor: null }); return; }
    if (path === "/api/v1/artifacts") {
      const cursor = url.searchParams.get("cursor");
      if (cursor && secondPageShouldFail) { secondPageShouldFail = false; json({}, 503); return; }
      const entries = url.searchParams.has("projectId") ? [scoped] : cursor ? [first, second] : [first];
      json({ entries, nextCursor: entries.length === 1 && entries[0] === first ? "next" : null });
      return;
    }
    if (path === "/api/v1/artifacts/" + artifact + "/preview") {
      previewWait = () => json({ entry: first, preview: { type: "text", text: "NÃO MOSTRAR EM OUTRO PROJETO", truncated: true } });
      return;
    }
    if (path === "/api/v1/artifacts/" + scoped.id + "/preview") {
      json({ entry: { ...scoped, sha256: "different" }, preview: { type: "text", text: "VERSÃO NÃO VERIFICADA", truncated: false } });
      return;
    }
    if (path === "/api/v1/artifacts/" + scoped.id + "/download") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="Escopo.docx"' }).end("bytes sintéticos");
      return;
    }
    json({}, 404);
  });
  let browser;
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + server.address().port;
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args: ["--no-sandbox"] });
    const page = await browser.newPage({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
    await page.goto(origin);
    await page.getByRole("heading", { name: longName }).waitFor();
    await page.getByRole("option", { name: "Projeto teste" }).waitFor({ state: "attached" });
    assert.deepEqual(operations.slice().sort(), ["/api/v1/artifacts?limit=50", "/api/v1/projects"]);
    assert.equal(await page.getByRole("button", { name: "Lista" }).getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("html").evaluate(el => el.scrollWidth <= el.clientWidth), true);
    const grid = page.getByRole("button", { name: "Grade" });
    await grid.focus();
    await page.keyboard.press("Enter");
    assert.equal(await grid.getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("html").evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.ok(await grid.evaluate(el => el.getBoundingClientRect().height >= 44));
    await page.getByRole("searchbox").fill("relatorio");
    await page.getByRole("heading", { name: longName }).waitFor();
    await page.getByRole("searchbox").fill("");
    await page.getByRole("button", { name: "Carregar mais" }).click();
    await page.getByText("Os arquivos já carregados continuam nesta lista.", { exact: false }).waitFor();
    assert.equal(await page.getByRole("heading", { name: longName }).count(), 1);
    await page.getByRole("button", { name: "Tentar novamente" }).click();
    await page.getByRole("heading", { name: "Notas.md" }).waitFor();
    assert.equal(await page.getByRole("heading", { name: longName }).count(), 1);
    await page.getByLabel("Tipo").selectOption("md");
    assert.equal(await page.getByRole("heading", { name: longName }).count(), 0);
    await page.getByLabel("Tipo").selectOption("");
    await page.getByRole("button", { name: "Pré-visualizar " + longName }).click();
    await page.getByText("Carregando pré-visualização…").waitFor();
    for (let n = 0; !previewWait && n < 100; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(previewWait);
    await page.getByLabel("Escopo da biblioteca").selectOption(project);
    await page.getByRole("heading", { name: scoped.name }).waitFor();
    previewWait();
    assert.equal(await page.getByRole("heading", { name: longName }).count(), 0);
    await page.getByRole("button", { name: "Pré-visualizar " + scoped.name }).click();
    await page.getByText("Pré-visualização indisponível. Feche e tente novamente.").waitFor();
    assert.equal(await page.getByText("NÃO MOSTRAR EM OUTRO PROJETO").count(), 0);
    assert.equal(await page.getByText("VERSÃO NÃO VERIFICADA").count(), 0);
    const downloading = page.waitForEvent("download");
    await page.getByRole("link", { name: "Baixar " + scoped.name }).click();
    assert.equal((await downloading).suggestedFilename(), scoped.name);
    assert.equal(await page.evaluate(() => localStorage.length), 0);
  } finally {
    await browser?.close();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
});
