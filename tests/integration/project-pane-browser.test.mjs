import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import process from "node:process";
import { test } from "node:test";

const require=createRequire(import.meta.url);
const {build}=require("esbuild");
const {chromium}=require(process.env.AION_TEST_PLAYWRIGHT_PACKAGE??"playwright");
const alpha="24a1925b-0372-4514-8cc9-7f387682755a",beta="83722be5-bc5f-42c0-ace3-89f13882d873";
const item=(id,name)=>({id,name,description:null,status:"ACTIVE",version:1});
const message=(id,text,seq)=>({id,role:"USER",text,seq});
const json=data=>({status:200,json:{data}});

test("Project history stays read-only; authenticated project changes require explicit recovery and archive confirmation",async()=>{
  const bundle=await build({entryPoints:["src/main.tsx"],bundle:true,write:false,jsx:"automatic",define:{"import.meta.env.PROD":"false"},loader:{".css":"empty"}});
  const server=createServer((req,res)=>{
    if(req.url==="/bundle.js")return res.writeHead(200,{"content-type":"text/javascript"}).end(bundle.outputFiles[0].contents);
    return res.writeHead(200,{"content-type":"text/html"}).end('<!doctype html><html lang="pt-BR"><div id="root"></div><script src="/bundle.js"></script></html>');
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  let browser;
  try{
    browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,args:["--no-sandbox"]});
    const page=await browser.newPage({viewport:{width:390,height:844}});
    page.setDefaultTimeout(7000);
    let listMode="closed",holdAlpha=false,authenticated=false,missionProofEnabled=false;
    const renames=[],archives=[];
    let proofCompleted=false,showSecondProof=false;
    let chatMode="enabled";
    let createdVersion=1;
    const created="3a155bf5-9528-4966-8524-7472c9fb741d",writes=[];
    const methods=[];
    const betaOlderCursors=[];
    let releaseSlow,slowArrived;
    const waiting=new Promise(resolve=>{releaseSlow=resolve;});
    const arrived=new Promise(resolve=>{slowArrived=resolve;});
    await page.route("**/api/**",async route=>{
      const url=new URL(route.request().url());methods.push(route.request().method());
      if(url.pathname==="/api/session")return route.fulfill(authenticated?json({user:{id:alpha},csrfToken:"fixture-csrf",missionProofEnabled}):{status:401,body:""});
      if(url.pathname==="/api/v1/missions/proof-status")
        return route.fulfill(json({items:[
          ...(showSecondProof?[{id:beta,createdAt:"2026-12-02T00:00:00.000Z"}]:[]),
          {id:alpha,createdAt:"2026-12-01T00:00:00.000Z"},
        ]}));
      if(url.pathname==="/api/v1/missions/"+alpha+"/proof-status")
        return route.fulfill(json({version:3,status:proofCompleted?"COMPLETED":"BLOCKED",completed:["READ"],timeline:[{step:"READ",committedAt:"2026-12-01T00:00:00.000Z"}],verified:false,guidance:proofCompleted?"REVIEW_PROOF":"READMIT_FROM_CURRENT_SOURCE"}));
      if(url.pathname.startsWith("/api/v1/missions/"))return route.fulfill({status:404,body:""});
      if(url.pathname==="/api/v1/chat/messages")return route.fulfill(chatMode==="unavailable"?{status:503,body:""}:
        json({conversationId:null,messages:[],nextCursor:null,admissionEnabled:chatMode==="enabled"}));
      if(url.pathname==="/api/v1/projects"){
        if(route.request().method()==="POST"){
          writes.push({token:route.request().headers()["x-csrf-token"],origin:route.request().headers().origin,body:route.request().postDataJSON()});
          if(writes.length===1)return route.fulfill({status:503,body:""});
          if(writes.length===2)return route.fulfill({status:409,body:""});
          listMode="created";
          return route.fulfill({status:200,json:{data:{...item(created,"Organização"),slug:"organizacao-2"}}});
        }
        if(listMode==="archived")return route.fulfill(json({items:[],nextCursor:null}));
        if(listMode==="created")return route.fulfill(json({items:[{...item(created,"Organização"),version:createdVersion}],nextCursor:null}));
        if(listMode==="closed")return route.fulfill({status:404,body:""});
        if(listMode==="empty")return route.fulfill(json({items:[],nextCursor:null}));
        return route.fulfill(json({items:[item(alpha,"Alfa"),item(beta,"Beta")],nextCursor:null}));
      }
      if(url.pathname==="/api/v1/projects/"+beta){
        if(route.request().method()==="GET")return route.fulfill(json({...item(beta,"Beta atualizado"),version:2}));
        if(route.request().method()==="PATCH"){
          renames.push({token:route.request().headers()["x-csrf-token"],origin:route.request().headers().origin,body:route.request().postDataJSON()});
          return route.fulfill(renames.length===1?{status:409,body:""}:json({...item(beta,"Beta definitivo"),version:3}));
        }
      }
      if(url.pathname==="/api/v1/projects/"+created&&route.request().method()==="PATCH"){
        archives.push({token:route.request().headers()["x-csrf-token"],origin:route.request().headers().origin,body:route.request().postDataJSON()});
        if(archives.length===1){createdVersion=2;return route.fulfill({status:409,body:""});}
        listMode="archived";
        return route.fulfill(json({...item(created,"Organização"),status:"ARCHIVED",version:3}));
      }
      if(url.pathname.includes(created))return route.fulfill(json({projectId:created,items:[],nextCursor:null}));
      if(url.pathname.includes(alpha)){
        const shouldHold=holdAlpha;
        if(shouldHold){slowArrived();await waiting;}
        try{return await route.fulfill(json({projectId:alpha,items:[message(alpha,"Segredo do Alfa",3)],nextCursor:null}));}
        catch(error){if(!page.isClosed()&&!shouldHold)throw error;return;}
      }
      if(url.pathname.includes(beta)){
        const old=url.searchParams.get("cursor")==="older-beta";
        if(old){
          betaOlderCursors.push(url.searchParams.get("cursor"));
          if(betaOlderCursors.length===1)return route.fulfill({status:503,body:""});
        }
        return route.fulfill(json({projectId:beta,items:[message(old?alpha:beta,old?"Beta anterior":"Beta atual",old?1:2)],nextCursor:old?null:"older-beta"}));
      }
      return route.fulfill({status:404,body:""});
    });
    const origin="http://127.0.0.1:"+server.address().port;
    await page.goto(origin);
    await page.getByRole("link",{name:"Entrar com Google"}).waitFor();
    assert.equal(await page.getByRole("button",{name:"Projetos"}).count(),0);
    authenticated=true;await page.reload();
    await page.getByRole("button",{name:"Projetos"}).click();
    await page.getByText("Projetos ainda não estão disponíveis.").waitFor();
    assert.equal(await page.getByRole("button",{name:"Novo projeto"}).count(),0);
    listMode="empty";
    await page.getByRole("button",{name:"Chat",exact:true}).click();
    await page.getByRole("textbox",{name:"Mensagem"}).fill("Rascunho no Main Chat");
    await page.getByRole("button",{name:"Projetos"}).click();
    await page.getByText("Nenhum projeto ativo.").waitFor();
    listMode="ready";
    await page.getByRole("button",{name:"Chat",exact:true}).click();
    assert.equal(await page.getByRole("textbox",{name:"Mensagem"}).inputValue(),"Rascunho no Main Chat");
    await page.getByRole("button",{name:"Projetos"}).click();
    await page.getByRole("button",{name:"Alfa"}).click();
    await page.getByText("Segredo do Alfa").waitFor();
    await page.getByRole("button",{name:"Beta"}).click();
    assert.equal(await page.getByText("Segredo do Alfa").count(),0);
    await page.getByText("Beta atual").waitFor();
    holdAlpha=true;
    await page.getByRole("button",{name:"Alfa"}).click();
    await Promise.race([arrived,new Promise((_,reject)=>{const timeout=setTimeout(()=>reject(Error("Slow response did not start")),7000);timeout.unref();})]);
    assert.equal(await page.getByText("Beta atual").count(),0);
    await page.getByRole("button",{name:"Beta"}).click();
    await page.getByText("Beta atual").waitFor();
    releaseSlow();
    await page.getByRole("button",{name:"Carregar mensagens anteriores"}).click();
    await page.getByText("Não consegui carregar mensagens anteriores.").waitFor();
    assert.equal(await page.getByText("Beta atual").count(),1);
    assert.equal(await page.getByText("Beta anterior").count(),0);
    await page.getByRole("button",{name:"Tentar histórico de novo"}).click();
    await page.getByText("Beta anterior").waitFor();
    assert.deepEqual(betaOlderCursors,["older-beta","older-beta"]);
    assert.equal(await page.getByText("Beta atual").count(),1);
    assert.equal(await page.getByText("Segredo do Alfa").count(),0);
    assert.equal(await page.getByRole("button",{name:"Enviar"}).count(),0);
    assert.ok(methods.length>0&&methods.every(x=>x==="GET"));
    await page.getByRole("button",{name:"Renomear projeto selecionado"}).click();
    const desired=page.getByRole("textbox",{name:"Novo nome do projeto"});
    await desired.fill("Beta definitivo");
    const save=page.getByRole("button",{name:"Salvar novo nome"});
    await save.click();
    await page.getByText(/O projeto mudou/).waitFor();
    assert.equal(await save.isEnabled(),false);
    assert.equal(renames.length,1);
    await page.getByRole("button",{name:"Consultar versão atual"}).click();
    await page.getByText("Nome atual: Beta atualizado").waitFor();
    assert.equal(await desired.inputValue(),"Beta definitivo");
    assert.equal(renames.length,1);
    await save.click();
    await page.getByRole("heading",{name:"Histórico de Beta definitivo"}).waitFor();
    await page.getByText("Beta anterior").waitFor();
    assert.deepEqual(renames,[
      {token:"fixture-csrf",origin,body:{expectedVersion:1,fields:{name:"Beta definitivo"}}},
      {token:"fixture-csrf",origin,body:{expectedVersion:2,fields:{name:"Beta definitivo"}}},
    ]);
    await page.getByRole("button",{name:"Novo projeto"}).click();
    await page.getByRole("textbox",{name:"Nome do projeto"}).fill("Organização");
    await page.getByRole("textbox",{name:"Identificador do projeto"}).fill("invalid SLUG");
    await page.getByRole("button",{name:"Criar projeto"}).click();
    await page.getByRole("alert").getByText(/letras minúsculas/).waitFor();
    assert.equal(writes.length,0);
    const identifier=page.getByRole("textbox",{name:"Identificador do projeto"});
    await identifier.fill("organizacao");
    await page.getByRole("textbox",{name:"Descrição (opcional)"}).fill("Dados sintéticos");
    await page.getByRole("button",{name:"Criar projeto"}).click();
    await page.getByRole("alert").getByText(/Não consegui confirmar/).waitFor();
    assert.equal(writes.length,1);
    assert.equal(await identifier.inputValue(),"organizacao");
    await page.getByRole("button",{name:"Criar projeto"}).click();
    await page.getByRole("alert").getByText(/já está em uso/).waitFor();
    assert.equal(writes.length,2);assert.deepEqual(writes[0],writes[1]);
    await identifier.fill("organizacao-2");
    await page.getByRole("button",{name:"Criar projeto"}).click();
    await page.getByRole("heading",{name:"Histórico de Organização"}).waitFor();
    assert.deepEqual(writes[0],{token:"fixture-csrf",origin,body:{name:"Organização",slug:"organizacao",description:"Dados sintéticos",mode:"PERSONAL"}});
    assert.equal(writes[2].body.slug,"organizacao-2");
    const startArchive=page.getByRole("button",{name:"Arquivar projeto selecionado"});
    await startArchive.click();
    await page.getByRole("heading",{name:"Arquivar Organização?"}).waitFor();
    await page.getByRole("button",{name:"Não arquivar"}).click();
    assert.equal(archives.length,0);
    await startArchive.click();
    const confirm=page.getByRole("button",{name:"Confirmar arquivamento"});
    await confirm.click();
    await page.getByText(/O projeto mudou/).waitFor();
    assert.equal(archives.length,1);
    assert.equal(await confirm.count(),0);
    await page.getByRole("button",{name:"Atualizar lista de projetos"}).click();
    await page.getByRole("button",{name:"Organização",exact:true}).click();
    await startArchive.click();
    await confirm.click();
    await page.getByText("Projeto arquivado.",{exact:true}).waitFor();
    await page.getByText("Nenhum projeto ativo.").waitFor();
    assert.equal(await page.getByRole("heading",{name:"Histórico de Organização"}).count(),0);
    assert.deepEqual(archives,[
      {token:"fixture-csrf",origin,body:{expectedVersion:1,fields:{status:"ARCHIVED"}}},
      {token:"fixture-csrf",origin,body:{expectedVersion:2,fields:{status:"ARCHIVED"}}},
    ]);
    assert.ok(!methods.includes("DELETE"));
    await page.getByRole("button",{name:"Missões",exact:true}).click();
    assert.equal(await page.getByRole("heading",{name:"Prova de missão"}).count(),0);
    missionProofEnabled=true;await page.reload();
    await page.getByRole("button",{name:"Missões",exact:true}).click();
    await page.getByRole("heading",{name:"Prova de missão"}).waitFor();
    const recent=page.getByRole("button",{name:/Prova 24a1925b/});
    await recent.waitFor();
    const marker=methods.length;
    const mission=page.getByRole("textbox",{name:"Identificador da missão"});
    const consult=page.getByRole("button",{name:"Consultar prova"});
    await mission.fill("invalid");await consult.click();
    await page.getByText("Informe um identificador de missão válido.").waitFor();
    assert.equal(methods.length,marker);
    await recent.click();
    await page.getByText("Estado: Bloqueada.").waitFor();
    await page.getByText(/A origem mudou/).waitFor();
    assert.equal(await page.getByRole("button",{name:/Prova 83722be5/}).count(),0);
    showSecondProof=true;
    await page.getByRole("button",{name:"Atualizar lista de provas"}).click();
    await page.getByRole("button",{name:/Prova 83722be5/}).waitFor();
    await page.getByText("Estado: Bloqueada.").waitFor();
    assert.equal(await page.getByRole("list",{name:"Etapas registradas"}).locator("time").getAttribute("datetime"),"2026-12-01T00:00:00.000Z");
    proofCompleted=true;
    await consult.click();
    await page.getByText("Estado: Encerrada sem prova verificada.").waitFor();
    const [download]=await Promise.all([page.waitForEvent("download"),page.getByRole("button",{name:"Baixar resumo da prova"}).click()]);
    assert.equal(download.suggestedFilename(),"aion-prova-24a1925b.json");
    assert.deepEqual(JSON.parse(await readFile(await download.path(),"utf8")),{
      schemaVersion:1,classification:"LOCAL_UNSIGNED_SUMMARY",missionId:alpha,
      version:3,status:"COMPLETED",verified:false,guidance:"REVIEW_PROOF",
      timeline:[{step:"READ",committedAt:"2026-12-01T00:00:00.000Z"}],
    });
    await mission.fill(beta);
    assert.equal(await page.getByRole("button",{name:"Baixar resumo da prova"}).count(),0);
    assert.equal(await page.getByText("Estado: Bloqueada.").count(),0);
    await consult.click();
    await page.getByText("Não encontrei uma prova de missão disponível.").waitFor();
    assert.ok(methods.slice(marker).every(method=>method==="GET"));
    await page.getByRole("button",{name:"Chat",exact:true}).click();
    chatMode="unavailable";
    await page.getByRole("button",{name:"Atualizar",exact:true}).click();
    await page.getByText(/Não foi possível confirmar o acesso ao histórico/).waitFor();
    assert.equal(await page.getByRole("textbox",{name:"Mensagem"}).isEnabled(),false);
    chatMode="read-only";
    await page.getByRole("button",{name:"Atualizar",exact:true}).click();
    await page.getByText(/Histórico disponível em modo somente leitura/).waitFor();
    assert.equal(await page.getByRole("textbox",{name:"Mensagem"}).isEnabled(),false);
    chatMode="enabled";
    await page.getByRole("button",{name:"Atualizar",exact:true}).click();
    await page.getByRole("textbox",{name:"Mensagem"}).fill("Só um rascunho local");
    assert.equal(await page.getByText(/Histórico disponível em modo somente leitura/).count(),0);
  }finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
});
