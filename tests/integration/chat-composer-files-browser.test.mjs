import assert from "node:assert/strict";
import {createServer} from "node:http";
import {createRequire} from "node:module";
import {test} from "node:test";

const require=createRequire(import.meta.url);
const {build}=require("esbuild");
const enabled=process.env.AION_TEST_COMPOSER_FILES_BROWSER==="1";
const fileId="6d36e49a-876c-4dbb-b7dc-8cd9fb253551";
const uploadId="7e5a265c-1ac6-44cf-9b17-c0cc404041ab";
const content="Só o contexto autorizado";

test("mobile composer waits for verified text and retries using the same file ids and receipt",{skip:!enabled,timeout:35_000},async()=>{
  const {chromium}=require(process.env.AION_TEST_PLAYWRIGHT_PACKAGE??"playwright");
  const bundle=await build({stdin:{resolveDir:process.cwd(),contents:[
      'import {createElement} from "react";',
      'import {createRoot} from "react-dom/client";',
      'import {PersistentChat} from "./src/features/chat/PersistentChat.tsx";',
      'createRoot(document.getElementById("root")).render(createElement(PersistentChat,{userId:"fixture-owner",csrfToken:"fixture"}));',
    ].join("\n")},bundle:true,jsx:"automatic",write:false,define:{"process.env.NODE_ENV":'"production"'}});
  const admissions=[];
  let finishUpload;
  const verified=new Promise(resolve=>{finishUpload=resolve;});
  let resolveVerification;
  const verificationRequested=new Promise(resolve=>{resolveVerification=resolve;});
  const upload={uploadId,artifactId:fileId,status:"STAGING",expectedBytes:Buffer.byteLength(content),partBytes:1024,partCount:1,purpose:"CHAT_TEXT"};
  const server=createServer(async(req,res)=>{
    const json=(data,status=200)=>{res.writeHead(status,{"content-type":"application/json"}).end(JSON.stringify({data}));};
    if(req.url==="/"){res.setHeader("content-type","text/html; charset=utf-8");res.end('<!doctype html><html lang="pt-BR"><meta charset="utf-8"><div id="root"></div><script src="/preview.js"></script></html>');return;}
    if(req.url==="/preview.js"){res.setHeader("content-type","text/javascript");res.end(bundle.outputFiles[0].contents);return;}
    if(req.url==="/api/v1/uploads"&&req.method==="POST"){req.resume();json(upload,201);return;}
    if(req.url==="/api/v1/uploads/"+uploadId+"/parts/1"){req.resume();json({partNo:1});return;}
    if(req.url==="/api/v1/uploads/"+uploadId+"/complete"){
      resolveVerification();
      await verified;
      json({...upload,status:"READY"});return;
    }
    if(req.url?.startsWith("/api/v1/chat/messages")){
      if(req.method==="POST"){
        const chunks=[];for await(const chunk of req)chunks.push(chunk);
        admissions.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if(admissions.length===1){res.writeHead(503,{"content-type":"application/json"}).end('{"error":{"code":"FIXTURE_LOST_ACK"}}');return;}
        json({taskId:"synthetic-task"},202);return;
      }
      json({conversationId:null,messages:[],nextCursor:null,admissionEnabled:true,admissionState:"READY",composerFilesEnabled:true});return;
    }
    res.writeHead(404).end();
  });
  let browser;
  try{
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,args:["--no-sandbox"]});
    const page=await browser.newPage({viewport:{width:390,height:844}});
    await page.goto("http://127.0.0.1:"+server.address().port);
    await page.getByText("Arquivos privados e opções de upload").waitFor();
    const question=page.getByRole("textbox",{name:"Mensagem",exact:true});
    await question.fill("O que o arquivo diz?");
    const send=page.getByRole("button",{name:"Enviar",exact:true});
    await page.getByRole("button",{name:"Anexar arquivo",exact:true}).click();
    const chooser=page.waitForEvent("filechooser");
    await page.getByRole("button",{name:"Arquivos",exact:true}).click();
    await (await chooser).setFiles({name:"contexto.txt",mimeType:"text/plain",buffer:Buffer.from(content)});
    await Promise.race([verificationRequested,new Promise((_,reject)=>setTimeout(()=>reject(Error("No completed upload request reached the fixture")),10_000).unref())]);
    assert.equal(await send.isDisabled(),true);
    assert.equal(admissions.length,0);
    finishUpload();
    const sourceList=page.getByRole("list",{name:"Textos anexados ao próximo pedido"});
    await sourceList.getByRole("button",{name:"Remover contexto.txt"}).waitFor();
    await send.click();
    await page.getByRole("button",{name:"Tentar o mesmo envio"}).waitFor();
    assert.deepEqual(admissions[0]?.attachmentIds,[fileId]);
    assert.equal(admissions[0]?.externalRead,undefined);
    assert.equal(admissions[0]?.text,"O que o arquivo diz?");
    await page.reload();
    await page.getByRole("button",{name:"Tentar o mesmo envio"}).click();
    await page.getByRole("button",{name:"Tentar o mesmo envio"}).waitFor({state:"hidden"});
    assert.equal(admissions.length,2);
    assert.deepEqual(admissions[1],admissions[0]);
    admissions.length=0;
    await question.fill("Resuma a planilha.");
    assert.equal(await page.locator('[name="readAction"]').inputValue(),"sheets.get");
    await page.locator('[name="readFirst"]').fill("fixture-sheet");
    await page.locator('[name="readSecond"]').fill("A1:C4");
    await send.click();
    assert.equal(admissions.length,0);
    await page.locator('[name="readConsent"]').check();
    await send.click();
    await page.getByRole("button",{name:"Tentar o mesmo envio"}).waitFor();
    assert.deepEqual(admissions[0].externalRead,{input:{action:"sheets.get",fileId:"fixture-sheet",range:"A1:C4"},allowModelAccess:true,dispatchMode:"BEFORE_BRAIN"});
    await page.reload();
    page.once("dialog",dialog=>dialog.accept());
    await page.getByRole("button",{name:"Tentar o mesmo envio"}).click();
    await page.getByRole("button",{name:"Tentar o mesmo envio"}).waitFor({state:"hidden"});
    assert.deepEqual(admissions[1],admissions[0]);
  }finally{
    finishUpload();
    await browser?.close();
    if(server.listening)await new Promise(resolve=>server.close(resolve));
  }
});

test("GitHub commit card recovers after a lost response and reload without re-sending", {skip:!enabled,timeout:35_000}, async()=>{
  const {chromium}=require(process.env.AION_TEST_PLAYWRIGHT_PACKAGE??"playwright");
  const operation="f3be9132-508b-4cff-9b2f-c50cb5e673ac";
  const sha="b".repeat(40);
  const proposal={repository:"example/project",expectedHead:"a".repeat(40),message:"Update fixture",
    edits:[{path:"src/demo.ts",text:"export const newValue = true;"}]};
  const bundle=await build({stdin:{resolveDir:process.cwd(),contents:[
    'import {createElement} from "react";',
    'import {createRoot} from "react-dom/client";',
    'import {GitHubMainCommit} from "./src/features/chat/GitHubMainCommit.tsx";',
    'createRoot(document.getElementById("root")).render(createElement(GitHubMainCommit,'+
      JSON.stringify({proposal,csrfToken:"fixture",messageKey:"fixture:1"})+'));',
  ].join("\n")},bundle:true,jsx:"automatic",write:false,define:{"process.env.NODE_ENV":'"production"'}});
  const commands=[];
  const writes=new Set();
  const server=createServer(async(req,res)=>{
    if(req.url==="/"){res.setHeader("content-type","text/html; charset=utf-8");res.end('<!doctype html><html lang="pt-BR"><meta charset="utf-8"><div id="root"></div><script src="/preview.js"></script></html>');return;}
    if(req.url==="/preview.js"){res.setHeader("content-type","text/javascript");res.end(bundle.outputFiles[0].contents);return;}
    if(req.method==="POST"&&req.url==="/api/v1/integrations/github/main-commit"){
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const command=JSON.parse(Buffer.concat(chunks).toString("utf8"));
      commands.push(command);
      if(command.action==="commit"){
        // A socket reset can cause Chromium to retransmit the HTTP request.
        // Model the server's single-use operation: one GitHub write per ID.
        writes.add(command.operation);
        res.destroy();return;
      }
      const data=command.action==="review"?{operation,files:[{path:"src/demo.ts",before:"",after:proposal.edits[0].text}]}:{state:"COMMITTED",sha};
      res.setHeader("content-type","application/json");res.end(JSON.stringify({data}));return;
    }
    res.writeHead(404).end();
  });
  let browser;
  try{
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,args:["--no-sandbox"]});
    const page=await browser.newPage({viewport:{width:390,height:844}});
    await page.goto("http://127.0.0.1:"+server.address().port);
    await page.getByRole("button",{name:"Revisar proposta de commit"}).click();
    await page.getByRole("button",{name:"Aprovar e gravar na main"}).click();
    await page.getByText("Não consegui confirmar o resultado.",{exact:false}).waitFor();
    assert.deepEqual([...writes],[operation]);
    assert.deepEqual(commands[0],{action:"review",proposal});
    const commitRequests=commands.slice(1);
    assert.ok(commitRequests.length>=1);
    for(const command of commitRequests)assert.deepEqual(command,{action:"commit",proposal,operation});
    const beforeReload=commands.length;
    await page.reload();
    assert.equal(await page.getByRole("button",{name:"Aprovar e gravar na main"}).count(),0);
    await page.getByRole("button",{name:"Conferir resultado sem reenviar"}).click();
    const link=page.getByRole("link",{name:"Ver commit gravado na main"});
    await link.waitFor();
    assert.equal(await link.getAttribute("href"),"https://github.com/example/project/commit/"+sha);
    assert.deepEqual(commands.slice(beforeReload),[{action:"status",proposal,operation}]);
    assert.deepEqual([...writes],[operation]);
  }finally{
    await browser?.close();
    if(server.listening)await new Promise(resolve=>server.close(resolve));
  }
});
