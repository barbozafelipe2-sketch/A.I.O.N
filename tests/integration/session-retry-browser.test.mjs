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

test("workspace keeps the send control round and visible across screen sizes",async()=>{
  const server=await preview({preview:{host:"127.0.0.1",port:0},configFile:"vite.config.ts"});
  let browser;
  try{
    browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
    const page=await browser.newPage({serviceWorkers:"block"});
    await page.route("**/api/**",route=>{
      const url=route.request().url();
      const data=url.endsWith("/api/session")?{user:{id:"fixture"},csrfToken:"fixture"}:
        url.includes("/chat/messages")?{messages:[],admissionEnabled:true,admissionState:"READY",nextCursor:null}:
        {items:[],workerEnabled:false,entries:[],nextCursor:null};
      return route.fulfill({json:{data}});
    });
    await page.goto("http://127.0.0.1:"+server.httpServer.address().port);
    await page.locator(".launch").waitFor();
    await page.evaluate(()=>globalThis.document.fonts.ready);
    for(const [width,height] of [[320,640],[390,844],[768,1024],[1024,768],[1440,900]]){
      await page.setViewportSize({width,height});
      for(const draft of ["","Minha agenda amanhã"]){
        await page.getByTestId("aion-message").fill(draft);
        const button=page.getByRole("button",{name:"Enviar",exact:true});
        const box=await button.boundingBox();
        assert.equal(box.width,44);
        assert.equal(box.height,44);
        assert.ok(box.x>=0&&box.x+box.width<=width&&box.y>=0&&box.y+box.height<=height);
        assert.equal(await button.evaluate(el=>globalThis.getComputedStyle(el).borderRadius),"50%");
        assert.ok(await page.locator(".conversation").evaluate(el=>el.scrollWidth<=el.clientWidth));
      }
    }
  }finally{
    try{await browser?.close();}finally{await new Promise(resolve=>server.httpServer.close(resolve));}
  }
});
