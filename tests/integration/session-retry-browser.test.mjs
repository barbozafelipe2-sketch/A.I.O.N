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
        url.includes("/chat/messages")?{messages:[],admissionEnabled:true,admissionState:"READY",nextCursor:null,manualModelModes:["chat","code","codex","sonnet56"]}:
        {items:[],workerEnabled:false,entries:[],nextCursor:null};
      return route.fulfill({json:{data}});
    });
    await page.goto("http://127.0.0.1:"+server.httpServer.address().port);
    await page.locator(".launch").waitFor();
    const provider=page.getByRole("combobox",{name:"Provedor"});
    const modes=page.getByRole("combobox",{name:"Nível e modelo"});
    await provider.waitFor();
    assert.equal(await provider.inputValue(),"");
    assert.equal(await modes.inputValue(),"");
    assert.equal(await modes.isDisabled(),true);
    await provider.selectOption("anthropic");
    assert.equal(await modes.locator('option[value="haiku55"]').isDisabled(),true);
    await modes.selectOption("sonnet56");
    assert.equal(await modes.inputValue(),"sonnet56");
    await provider.selectOption("gemini");
    assert.equal(await modes.inputValue(),"");
    await modes.selectOption("chat");
    assert.equal(await modes.inputValue(),"chat");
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
        const composer=await page.locator(".aion-composer").boundingBox();
        const field=await page.getByTestId("aion-message").boundingBox();
        assert.ok(field.width>composer.width-32&&field.y+field.height<=box.y+2);
        assert.ok(composer.height<155);
      }
    }
  }finally{
    try{await browser?.close();}finally{await new Promise(resolve=>server.httpServer.close(resolve));}
  }
});

test("returning to personal chat preserves scroll and only suggests a source when relevant",async()=>{
  const server=await preview({preview:{host:"127.0.0.1",port:0},configFile:"vite.config.ts"});
  let browser;
  try{
    browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
    const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:"block"});
    page.setDefaultTimeout(7000);
    const messages=Array.from({length:35},(_,i)=>({id:`fixture-${i}`,seq:i+1,version:1,role:"USER",status:"COMPLETE",
      contentText:`Mensagem de prova ${i+1}. `+"Conteúdo de teste. ".repeat(7),createdAt:"2026-12-18T20:00:00Z"}));
    await page.route("**/api/**",route=>{
      const url=route.request().url();
      const data=url.endsWith("/api/session")?{user:{id:"fixture"},csrfToken:"fixture"}:
        url.includes("/chat/messages")?{messages,admissionEnabled:true,admissionState:"READY",nextCursor:null}:
        {items:[],workerEnabled:false,entries:[],nextCursor:null};
      return route.fulfill({json:{data}});
    });
    await page.goto("http://127.0.0.1:"+server.httpServer.address().port);
    const history=page.getByRole("list",{name:"Histórico"});
    await history.locator("[data-chat-message]").last().waitFor();
    await page.waitForFunction(()=>{const e=globalThis.document.querySelector('ol[aria-label="Histórico"]');return e&&e.scrollHeight-e.clientHeight-e.scrollTop<8;});
    const draft=page.getByTestId("aion-message");
    assert.equal(await page.getByText("Fonte da mensagem",{exact:true}).count(),0);
    await draft.fill("Minha agenda amanhã");
    await page.getByRole("checkbox",{name:/Autorizo esta consulta/}).waitFor();
    await page.getByRole("button",{name:"Enviar sem consultar"}).click();
    await page.locator("input[name=readAction]").waitFor({state:"detached"});
    assert.equal(await page.locator("input[name=readAction]").count(),0);
    await draft.fill("");
    await history.evaluate(e=>{e.scrollTop=420;e.dispatchEvent(new Event("scroll"));});
    const before=await history.evaluate(e=>e.scrollTop);
    assert.ok(before>200);
    await page.getByRole("button",{name:"Menu",exact:true}).click();
    await page.locator("#aion-navigation button").filter({hasText:/^Projetos$/}).click();
    await history.waitFor({state:"hidden"});
    await page.getByRole("button",{name:"Menu",exact:true}).click();
    await page.locator("#aion-navigation button").filter({hasText:/^Chat$/}).click();
    await history.waitFor();
    const after=await history.evaluate(e=>e.scrollTop);
    assert.ok(Math.abs(before-after)<=4,`scroll changed from ${before} to ${after}`);
  }finally{
    try{await browser?.close();}finally{await new Promise(resolve=>server.httpServer.close(resolve));}
  }
});
