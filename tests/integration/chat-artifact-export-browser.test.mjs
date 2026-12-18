import assert from "node:assert/strict";
import {createServer} from "node:http";
import {createRequire} from "node:module";
import {test} from "node:test";

const require=createRequire(import.meta.url);
const enabled=process.env.AION_TEST_CHAT_ARTIFACT_EXPORT_BROWSER==="1";
const ids={
  answer:"d567c99d-31c5-4c5d-aa49-561fa070c398",
  generation:"cb8ee5e8-eca0-4743-885a-8b3911ee2edc",
  artifact:"5de5f9c3-548a-472e-81d2-43ba2ab45c4f",
};
test("the owner can reopen a queued chat export without a second submission",{skip:!enabled,timeout:35_000},async()=>{
  const {build}=require("esbuild");
  const {chromium}=require(process.env.AION_TEST_PLAYWRIGHT_PACKAGE??"playwright");
  const bundle=await build({stdin:{resolveDir:process.cwd(),contents:[
    'import {createElement} from "react";',
    'import {createRoot} from "react-dom/client";',
    'import {PersistentChat} from "./src/features/chat/PersistentChat.tsx";',
    'const exportEnabled=new URLSearchParams(location.search).get("export")!=="off";',
    'createRoot(document.getElementById("root")).render(createElement(PersistentChat,{userId:"fixture-owner",csrfToken:"fixture",exportEnabled}));',
  ].join("\n")},bundle:true,jsx:"automatic",write:false,define:{"process.env.NODE_ENV":'"production"'}});
  const answer={id:ids.answer,seq:3,version:1,role:"ASSISTANT",status:"COMPLETE",generationId:ids.generation,contentText:"Resposta que pode ser exportada.",contentDeferred:false};
  const messages=[
    {...answer,id:"old",seq:1,superseded:true,contentText:"Resposta antiga."},
    {...answer,id:"partial",seq:2,status:"PARTIAL",contentText:"Resposta parcial."},
    answer
  ];
  const path="/api/v1/artifacts/chat/"+ids.answer+"/docx", operations=[];
  let state="NEW",browser;
  const server=createServer((req,res)=>{
    const url=new URL(req.url,"http://127.0.0.1");
    const json=(data,status=200)=>res.writeHead(status,{"content-type":"application/json"}).end(JSON.stringify({data}));
    if(url.pathname==="/"){res.setHeader("content-type","text/html; charset=utf-8");res.end('<!doctype html><html lang="pt-BR"><meta charset="utf-8"><div id="root"></div><script src="/preview.js"></script></html>');return;}
    if(url.pathname==="/preview.js"){res.setHeader("content-type","text/javascript");res.end(bundle.outputFiles[0].contents);return;}
    if(url.pathname==="/api/v1/chat/messages"){json({conversationId:null,messages,nextCursor:null,admissionEnabled:true,admissionState:"READY"});return;}
    if(url.pathname===path){
      operations.push([req.method,req.headers["x-csrf-token"]??null]);
      if(req.method==="POST"){
        state="QUEUED";
        // Server accepted, but the client did not receive a success receipt.
        json(null,503);return;
      }
      json({state,...(state==="NEW"?{}:{id:ids.artifact})});return;
    }
    res.writeHead(404).end();
  });
  try{
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,args:["--no-sandbox"]});
    const page=await browser.newPage({viewport:{width:390,height:844}});
    const origin="http://127.0.0.1:"+server.address().port;
    const button=page.getByRole("button",{name:"Exportar resposta",exact:true});
    await page.goto(origin+"?export=off");
    await page.getByText(answer.contentText).waitFor();
    assert.equal(await button.count(),0);
    await page.goto(origin);
    await button.waitFor();
    assert.equal(await button.count(),1);
    assert.deepEqual(operations,[]);
    await button.click();
    await page.getByRole("button",{name:"Preparar arquivo"}).click();
    await page.getByText("Na fila. Você pode fechar o app e voltar aqui depois.").waitFor();
    assert.deepEqual(operations,[["GET",null],["POST","fixture"],["GET",null]]);
    state="READY";
    await page.reload();
    await button.waitFor();
    assert.equal(operations.length,3);
    await button.click();
    const link=page.getByRole("link",{name:"Baixar DOCX"});
    await link.waitFor();
    assert.equal(await link.getAttribute("href"),"/api/v1/artifacts/"+ids.artifact+"/download");
    assert.deepEqual(operations,[["GET",null],["POST","fixture"],["GET",null],["GET",null]]);
  }finally{
    await browser?.close();
    if(server.listening)await new Promise(resolve=>server.close(resolve));
  }
});
