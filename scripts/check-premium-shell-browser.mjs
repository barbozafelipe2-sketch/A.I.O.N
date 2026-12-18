/* global document, window */
import {createRequire} from "node:module";
import {createServer} from "node:http";
import {readFile,stat} from "node:fs/promises";
import {resolve,extname,sep} from "node:path";
import assert from "node:assert/strict";
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_PACKAGE);
const root=resolve("dist");
const seen=[];
const narrationFixture=process.env.NARRATION_FIXTURE_MP3?await readFile(process.env.NARRATION_FIXTURE_MP3):null;
const narrationMessage="1749e5cb-4ef4-4ce9-8115-c452bfd52473";
let narrationRequests=0;
let checkOperationalDesks=false;
let notificationResponse=200, notificationHold=null;
let notificationRequests=0;
const fixtureNotification={id:"8eab5801-95dc-4aff-9d67-fc2cb393e556",kind:"ALERT",dedupeKey:"test",title:"Aviso sintético",body:null,critical:false,readAt:null,createdAt:"2030-01-01T08:00:00.000Z"};
function routineFixture(id,name,fields){
  return {id,name,version:1,scheduleVersion:1,revisionId:id,specHash:"fixture",enabled:false,
    nextDueAt:"2030-01-01T09:00:00.000Z",approvalStatus:null,expiresAt:null,expired:false,hasGrants:false,
    spec:{operation:"COUNT_PRIOR_OCCURRENCES",objective:"Count prior scheduled occurrences of this routine",
      acceptanceCriteria:["Return one nonnegative integer"],scope:{read:true},latePolicy:"SKIP",maxLatenessSeconds:300,
      schedule:{kind:"ONCE",timezone:"UTC",startAt:"2030-01-01T09:00:00.000Z"}},...fields};
}
let signedIn=true;
let taskStatus="QUEUED";
let verifyMissionDesk=false;
let forbiddenArtifactScope=false;
const fixtureId="deaa7799-4a7e-4075-a38a-35c97d0dd18b";
const anotherProject="a2aa7799-4a7e-4075-a38a-35c97d0dd18b";
const mismatchedProject="f28a7799-4a7e-4075-a38a-35c97d0dd18b";
const deniedProject="ab9d113d-787e-48a6-90e4-a033b9f73bf5";
const testProject=(id,name)=>({id,name,description:null,status:"ACTIVE",mode:"CODE",version:1});
const alpha=testProject(fixtureId,"Projeto Alfa"),beta=testProject(anotherProject,"Projeto Beta");
let delayAlpha;
const envelope=(res,data,status=200)=>res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"}).end(JSON.stringify({data}));
const server=createServer(async (req,res)=>{
  const u=new URL(req.url,"http://127.0.0.1");
  if(u.pathname.startsWith("/api/")) {
    seen.push([req.method,u.pathname]);
    if(u.pathname==="/api/session")return signedIn?envelope(res,{user:{id:"fixture-user"},csrfToken:"fixture-csrf",libraryEnabled:true}):envelope(res,null,401);
    if(narrationFixture&&u.pathname==="/api/v1/chat/narration"){
      const buffers=[];
      for await(const part of req) buffers.push(part);
      assert.equal(req.method,"POST");
      assert.equal(req.headers["x-csrf-token"],"fixture-csrf");
      assert.deepEqual(JSON.parse(Buffer.concat(buffers).toString("utf8")),{messageId:narrationMessage,version:1,projectId:null});
      narrationRequests++;
      return res.writeHead(200,{"Content-Type":"audio/mpeg","Cache-Control":"private, no-store"}).end(narrationFixture);
    }
    if(u.pathname==="/api/v1/chat/messages")return envelope(res,{conversationId:null,messages:[{id:"f28a7799-4a7e-4075-a38a-35c97d0dd18b",seq:1,role:"USER",status:"COMPLETE",taskId:"ab9d113d-787e-48a6-90e4-a033b9f73bf5",taskStatus,contentText:"Conversa de teste",version:1},...(narrationFixture?[{id:narrationMessage,seq:2,role:"ASSISTANT",status:"COMPLETE",contentText:"Narração de teste",version:1}]:[])],nextCursor:null,admissionEnabled:true,admissionState:"READY"});
    if(u.pathname==="/api/v1/notifications"){
      if(!checkOperationalDesks||u.searchParams.has("count"))return envelope(res,{unread:0});
      notificationRequests++;
      if(notificationHold)await notificationHold;
      return envelope(res,{unread:7,items:[fixtureNotification]},notificationResponse);
    }
    if(checkOperationalDesks&&u.pathname==="/api/v1/routines")return envelope(res,{workerEnabled:false,items:[
      routineFixture(fixtureId,"Agenda Horizonte",{enabled:true,approvalStatus:"APPROVED"}),
      routineFixture(anotherProject,"Rotina Aurora",{}),
      routineFixture(mismatchedProject,"Agenda encerrada",{nextDueAt:null}),
      routineFixture(deniedProject,"Rotina revogada",{approvalStatus:"REVOKED",nextDueAt:null}),
    ]});
    if(checkOperationalDesks&&u.pathname==="/api/v1/routines/"+fixtureId+"/occurrences")return envelope(res,{items:[],next:null});
    if(u.pathname==="/api/v1/artifacts"){
      assert.equal(u.searchParams.get("limit"),"12");
      assert.equal(u.searchParams.has("projectId"),false);
      return envelope(res,{nextCursor:null,entries:[
        {id:fixtureId,name:"Entrega verificada.pdf",kind:"pdf",projectId:forbiddenArtifactScope?fixtureId:null,source:"produced"},
        {id:"a2aa7799-4a7e-4075-a38a-35c97d0dd18b",name:"Anexo não é entrega.png",kind:"png",projectId:null,source:"upload"},
      ]});
    }
    if(u.pathname==="/api/v1/missions")return envelope(res,null,503);
    if(verifyMissionDesk&&u.pathname==="/api/v1/missions/cognitive"&&!u.search)return envelope(res,{canQueue:false,recentReauth:false,tools:{artifact:false,docs:false},items:[
      {id:fixtureId,title:"Missão aguardando autorização",status:"WAITING_APPROVAL"},
      {id:anotherProject,title:"Missão com entrega parcial",status:"PARTIAL"},
      {id:mismatchedProject,title:"Missão com entrega pronta",status:"COMPLETED"},
      {id:deniedProject,title:"Missão em estado novo",status:"FUTURE_STATUS"},
    ]});
    if(verifyMissionDesk&&u.pathname==="/api/v1/missions/cognitive/"+fixtureId)return envelope(res,{
      id:fixtureId,title:"Missão aguardando autorização",status:"WAITING_APPROVAL",reason_code:null,active_plan_version:2,result_ref:null,steps:[
        {id:anotherProject,step_key:"coletar",kind:"DETERMINISTIC",status:"DONE",output_ref:null},
        {id:mismatchedProject,step_key:"revisar",kind:"TOOL",status:"WAITING",output_ref:null},
      ],
    });
    if(u.pathname==="/api/v1/missions/cognitive")return envelope(res,{items:[
      {id:fixtureId,title:"Missão aguarda autorização",status:"WAITING_APPROVAL",total:2,done:0,running:0,waiting:1},
    ]});
    if(u.pathname==="/api/v1/projects")return envelope(res,{items:[alpha,beta],nextCursor:null});
    if(u.pathname==="/api/v1/projects/shared-with-me")return envelope(res,{items:[]});
    if(u.pathname==="/api/v1/projects/"+fixtureId){if(delayAlpha)await delayAlpha;return envelope(res,alpha);}
    if(u.pathname==="/api/v1/projects/"+anotherProject)return envelope(res,beta);
    if(u.pathname==="/api/v1/projects/"+mismatchedProject)return envelope(res,alpha);
    if(u.pathname==="/api/v1/projects/"+deniedProject)return envelope(res,null,404);
    return envelope(res,null,404);
  }
  const target=resolve(root,"."+u.pathname);
  const file=target.startsWith(root+sep)&&await stat(target).then(s=>s.isFile()).catch(()=>false)?target:resolve(root,"index.html");
  try{const types={".js":"text/javascript",".html":"text/html",".css":"text/css",".svg":"image/svg+xml",".webp":"image/webp",".json":"application/json"};
    const contents=await readFile(file);
    res.writeHead(200,{"Content-Type":types[extname(file)]??"application/octet-stream"}).end(contents);
  }catch{res.writeHead(404).end();}
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const origin="http://127.0.0.1:"+server.address().port;
let browser;
try{
 browser=await chromium.launch({executablePath:process.env.CHROMIUM,args:["--no-sandbox"]});
 const results=[];
 // Read from the private response endpoints in place, without opening a file or writing.
 for(const viewport of [{width:390,height:844},{width:1536,height:864}]){
   const inline=await browser.newContext({serviceWorkers:"block",viewport});
   try{
     await inline.route("**/*",r=>r.request().url().startsWith(origin+"/")?r.continue():r.abort());
     let reads=0;
     await inline.route("**/api/v1/chat/messages**",async route=>{
       const path=new URL(route.request().url()).pathname;
       if(path.endsWith("/segments")){
         reads++;
         const after=Number(new URL(route.request().url()).searchParams.get("after"));
         return route.fulfill({json:{data:{kind:"PAGE",generationId:"fixture-gen",segments:[{segmentNo:after+1,text:after?" Segue na mesma conversa.":"Resposta longa em duas partes."}],after:after+1,hasMore:after===0}}});
       }
       if(path.endsWith("/content")){
         reads++;
         return route.fulfill({json:{data:path.includes(fixtureId)?{text:"Mensagem antiga, agora na conversa.",generationId:null}:{text:null,generationId:null,downloadPath:"/api/v1/artifacts/"+anotherProject+"/content"}}});
       }
       return route.fulfill({json:{data:{messages:[
         {id:fixtureId,seq:1,role:"ASSISTANT",status:"COMPLETE",contentText:null,contentDeferred:true,version:1},
         {id:deniedProject,seq:2,role:"ASSISTANT",status:"COMPLETE",generationId:"fixture-gen",contentText:null,contentDeferred:true,version:1},
         {id:anotherProject,seq:3,role:"ASSISTANT",status:"COMPLETE",contentText:null,contentDeferred:true,version:1},
       ],nextCursor:null,admissionEnabled:true,admissionState:"READY"}}});
     });
     const inlinePage=await inline.newPage();
     await inlinePage.goto(origin+"/chat");
     await inlinePage.getByText("Mensagem antiga, agora na conversa.",{exact:true}).waitFor();
     await inlinePage.getByText("Resposta longa em duas partes. Segue na mesma conversa.",{exact:true}).waitFor();
     const download=inlinePage.getByRole("link",{name:"Baixar arquivo"});
     await download.waitFor();
     assert.equal(await download.getAttribute("href"),"/api/v1/artifacts/"+anotherProject+"/content");
     assert.equal(reads,4);
     assert.equal(await inlinePage.getByText("Abrir conteúdo",{exact:true}).count(),0);
     assert.equal(await inlinePage.getByText("Ferramentas de privacidade",{exact:true}).count(),0);
     assert.equal(await inlinePage.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
     if(process.env.AION_DESIGN_SHOTS)await inlinePage.screenshot({path:process.env.AION_DESIGN_SHOTS+"/chat-"+viewport.width+".png"});
     await inlinePage.goto(origin+"/settings");
     await inlinePage.getByRole("heading",{name:"Privacidade",exact:true}).waitFor();
   }finally { await inline.close(); }
 }
 results.push("390×844 e 1536×864: respostas segmentadas e antigas na conversa; download explícito; privacidade em Configurações.");
 // A confirmed send must release the composer even if the read side is slow.
 const sendContext=await browser.newContext({serviceWorkers:"block"});
 await sendContext.route("**/*",r=>r.request().url().startsWith(origin+"/")?r.continue():r.abort());
 const requests=[];
 let releaseHistory;
 const historyHeld=new Promise(resolve=>{releaseHistory=resolve;});
 let historyStarted;
 const historyWaiting=new Promise(resolve=>{historyStarted=resolve;});
 await sendContext.route("**/api/v1/chat/messages",async route=>{
   if(route.request().method()==="POST"){
     requests.push(route.request().postDataJSON());
     return route.fulfill({status:202,json:{data:{accepted:true}}});
   }
   if(requests.length){historyStarted();await historyHeld;}
   return route.fulfill({status:200,json:{data:{conversationId:null,messages:[],nextCursor:null,admissionEnabled:true,admissionState:"READY"}}});
 });
 try{
   const sendPage=await sendContext.newPage();
   await sendPage.goto(origin+"/chat");
   const sendBox=sendPage.getByRole("textbox",{name:"Mensagem",exact:true});
   const send=sendPage.getByRole("button",{name:"Enviar",exact:true});
   await sendBox.fill("Primeira pergunta");
   await send.click();
   let historyTimeout;
   try{await Promise.race([historyWaiting,new Promise((_,reject)=>{
     historyTimeout=setTimeout(()=>reject(Error("Não iniciou a leitura de histórico")),5000);
   })]);}finally{clearTimeout(historyTimeout);}
   await sendBox.fill("Segunda pergunta");
   await Promise.all([sendPage.waitForResponse(response=>response.request().method()==="POST"&&
     response.request().postDataJSON()?.text==="Segunda pergunta",{timeout:3000}),send.click({timeout:3000})]);
   assert.deepEqual(requests.map(r=>r.text),["Primeira pergunta","Segunda pergunta"]);
   assert.equal(new Set(requests.map(r=>r.clientMessageId)).size,2);
   results.push("Compositor libera após recibo, mesmo com histórico pendente PASS");
 }finally{releaseHistory();await sendContext.close();seen.length=0;}

 for(const [width,height] of [[320,568],[390,844],[844,390],[1440,900]]){
  const context=await browser.newContext({viewport:{width,height},isMobile:width<600,hasTouch:width<600,serviceWorkers:"block"});
  await context.route("**/*",r=>r.request().url().startsWith(origin+"/")?r.continue():r.abort());
  const page=await context.newPage();const errors=[];page.on("pageerror",e=>errors.push(e.stack??e.message));
  await page.goto(origin+"/chat");
  const box=page.getByRole("textbox",{name:"Mensagem",exact:true});
  await box.waitFor();
  await page.locator(".aion-orb[data-state=waiting]").waitFor();
  assert.equal(await page.locator(".aion-orb[data-state=executing]").count(),0);
  if(narrationFixture&&width===390){
    // Force the first asynchronous play to be denied as on restrictive mobile browsers.
    await page.evaluate(()=>{
      const original=window.HTMLMediaElement.prototype.play;
      let first=true;
      window.HTMLMediaElement.prototype.play=function(){
        if(first){first=false;return Promise.reject(new window.DOMException("fixture","NotAllowedError"));}
        return original.call(this);
      };
    });
    await page.getByRole("button",{name:"Ouvir resposta"}).click();
    const ready=page.getByRole("button",{name:"Tocar áudio"});
    await ready.waitFor();
    assert.equal(narrationRequests,1);
    assert.equal(await page.locator(".aion-orb[data-state=speaking]").count(),0);
    await ready.click();
    const stop=page.getByRole("button",{name:"Parar leitura"});
    await stop.waitFor();
    await page.locator(".aion-orb[data-state=speaking]").waitFor();
    await stop.click();
    await page.getByRole("button",{name:"Ouvir resposta"}).waitFor();
    assert.equal(narrationRequests,1);
  }
  await box.fill("Continuar sem perder rascunho");
  if(width<600){
   await page.locator(".premium-mobile-tabs").waitFor({state:"hidden"});
   await box.blur();
   await page.getByRole("navigation",{name:"Navegação principal"}).getByRole("button",{name:"Projetos"}).click();
   assert.match(page.url(),/\/projects$/);
   await page.goBack();
   await box.waitFor();
   assert.equal(await box.inputValue(),"Continuar sem perder rascunho");
   await box.blur();
   const more=page.getByRole("button",{name:"Mais",exact:true});
   await more.click();
   await page.getByRole("dialog",{name:"Área do A.I.O.N."}).waitFor();
   await page.keyboard.press("Escape");
   await page.getByRole("dialog",{name:"Área do A.I.O.N."}).waitFor({state:"hidden"});
   assert.equal(await more.evaluate(el=>document.activeElement===el),true);
  }
  if(width>=1200){
   const panel=page.locator("#aion-activity");
   await panel.getByText("Entrega verificada.pdf",{exact:true}).waitFor();
   await panel.getByText("Missão aguarda autorização",{exact:true}).waitFor();
   await panel.getByText("Visão parcial: uma fonte de missões está indisponível.").waitFor();
   assert.equal(await panel.getByText("Anexo não é entrega.png",{exact:true}).count(),0);
   assert.equal(await panel.getByText("Nenhuma missão ativa.").count(),0);
   if(process.env.AION_DESIGN_SHOTS){
     await box.fill("");
     await page.locator("header .brand").click();
     await page.getByRole("region",{name:"Início",exact:true}).waitFor();
     await page.screenshot({path:process.env.AION_DESIGN_SHOTS+"/home-"+width+".png"});
     await page.getByRole("button",{name:"Voltar à conversa"}).click();
   }
   await page.getByRole("button",{name:"Recolher atividade"}).click();
   await page.locator("#aion-activity").waitFor({state:"detached"});
   forbiddenArtifactScope=true;
   await page.getByRole("button",{name:"Mostrar atividade"}).click();
   await panel.getByText("Entregas indisponíveis.").waitFor();
   assert.equal(await panel.getByText("Entrega verificada.pdf",{exact:true}).count(),0);
   forbiddenArtifactScope=false;
  }
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  assert.equal(seen.filter(([,path])=>path==="/api/v1/artifacts").length,width>=1200?2:0);
  await page.goto(origin+"/settings");
  await page.getByRole("heading",{name:"Configurações",exact:true}).first().waitFor();
  await page.reload();
  await page.getByRole("heading",{name:"Configurações",exact:true}).first().waitFor();
  assert.equal(errors.length,0,errors.join("\n"));
  results.push(width+"×"+height+" PASS");
  await context.close();
 }
 assert.equal(seen.filter(([method,path])=>method==="POST"&&!(narrationFixture&&path==="/api/v1/chat/narration")).length,0);
 const projects=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:"block"});
 await projects.route("**/*",r=>r.request().url().startsWith(origin+"/")?r.continue():r.abort());
 const pp=await projects.newPage();
 await pp.goto(origin+"/projects/"+fixtureId);
 const desk=pp.getByRole("region",{name:"Workspace do projeto"});
 await desk.getByRole("heading",{name:"Projeto Alfa",exact:true}).waitFor();
 await pp.reload();
 await desk.getByRole("heading",{name:"Projeto Alfa",exact:true}).waitFor();
 await pp.getByRole("button",{name:"Projeto Beta · Code",exact:true}).click();
 await desk.getByRole("heading",{name:"Projeto Beta",exact:true}).waitFor();
 assert.equal(await desk.getByRole("heading",{name:"Projeto Alfa",exact:true}).count(),0);
 await pp.goBack();
 await desk.getByRole("heading",{name:"Projeto Alfa",exact:true}).waitFor();
 let releaseAlpha;
 delayAlpha=new Promise(resolve=>{releaseAlpha=resolve;});
 await pp.getByRole("button",{name:"Projeto Beta · Code",exact:true}).click();
 await desk.getByRole("heading",{name:"Projeto Beta",exact:true}).waitFor();
 const pendingAlpha=pp.waitForRequest(req=>req.url()===origin+"/api/v1/projects/"+fixtureId);
 await pp.getByRole("button",{name:"Projeto Alfa · Code",exact:true}).click();
 await pendingAlpha;
 await desk.getByText("Abrindo projeto…").waitFor();
 await pp.getByRole("button",{name:"Projeto Beta · Code",exact:true}).click();
 await desk.getByRole("heading",{name:"Projeto Beta",exact:true}).waitFor();
 releaseAlpha();
 delayAlpha=undefined;
 assert.equal(await desk.getByRole("heading",{name:"Projeto Alfa",exact:true}).count(),0);
 const deniedStart=seen.length;
 await pp.goto(origin+"/projects/"+deniedProject);
 await desk.getByText("Projeto indisponível nesta sessão.").waitFor();
 assert.equal(seen.slice(deniedStart).filter(([,path])=>path.startsWith("/api/v1/projects/"+deniedProject+"/")).length,0);
 const mismatchStart=seen.length;
 await pp.goto(origin+"/projects/"+mismatchedProject);
 await desk.getByText("Não consegui confirmar o acesso ao projeto.").waitFor();
 assert.equal(await desk.getByRole("heading",{name:"Projeto Alfa",exact:true}).count(),0);
 assert.equal(seen.slice(mismatchStart).filter(([,path])=>path.startsWith("/api/v1/projects/"+mismatchedProject+"/")).length,0);
 await projects.close();
 verifyMissionDesk=true;
 const missions=await browser.newContext({viewport:{width:320,height:568},serviceWorkers:"block"});
 await missions.route("**/*",r=>r.request().url().startsWith(origin+"/")?r.continue():r.abort());
 const mp=await missions.newPage();
 await mp.goto(origin+"/missions");
 const md=mp.getByRole("region",{name:"Missões por objetivo"});
 await md.getByRole("button",{name:"Aguardando · 1",exact:true}).click();
 await md.getByRole("button",{name:/Missão aguardando autorização/}).waitFor();
 assert.equal(await md.getByRole("button",{name:/Missão com entrega parcial/}).count(),0);
 await md.getByRole("button",{name:/Missão aguardando autorização/}).click();
 await md.getByText("1 de 2 etapas registradas no plano vigente.",{exact:true}).waitFor();
 assert.equal(await md.getByRole("progressbar").count(),0);
 await md.getByRole("button",{name:"Concluídas · 1",exact:true}).click();
 await md.getByRole("button",{name:/Missão com entrega pronta/}).waitFor();
 assert.equal(await md.getByRole("button",{name:/Missão em estado novo/}).count(),0);
 await md.getByRole("button",{name:"Todas · 4",exact:true}).click();
 await md.getByRole("button",{name:/Missão em estado novo.*Estado não reconhecido/}).waitFor();
 await missions.close();
 verifyMissionDesk=false;
 const isolated=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:"block"});
 const isolatedPage=await isolated.newPage();
 const downloaded=[];
 await isolated.route("**/*",route=>{
  const url=route.request().url();
  if(!url.startsWith(origin+"/"))return route.abort();
  downloaded.push(url);
  return /\/assets\/ProjectsPane-[^/]+\.js$/.test(url)?route.abort():route.continue();
 });
 await isolatedPage.goto(origin+"/chat");
 const kept=isolatedPage.getByRole("textbox",{name:"Mensagem",exact:true});
 await kept.waitFor();
 assert.ok(!downloaded.some(url=>/\/assets\/(?:ProjectsPane|LibraryPane|SettingsPane|MissionDesk|RoutineDesk)-/.test(url)),
  "secondary desks should not load on the chat entry");
 await kept.fill("Meu rascunho durante falha de código");
 await kept.blur();
 await isolatedPage.getByRole("navigation",{name:"Navegação principal"}).getByRole("button",{name:"Projetos"}).click();
 await isolatedPage.getByRole("alert").filter({hasText:"Não consegui carregar esta área."}).waitFor();
 await isolatedPage.getByRole("button",{name:"Voltar para a conversa"}).click();
 await kept.waitFor();
 assert.equal(await kept.inputValue(),"Meu rascunho durante falha de código");
 await isolated.close();
 assert.equal(seen.filter(([method,path])=>method==="POST"&&!(narrationFixture&&path==="/api/v1/chat/narration")).length,0);
 checkOperationalDesks=true;
 const ops=await browser.newContext({viewport:{width:320,height:568},serviceWorkers:"block"});
 await ops.route("**/*",route=>route.request().url().startsWith(origin+"/")?route.continue():route.abort());
 const opsPage=await ops.newPage();
 const opsStart=seen.length;
 await opsPage.goto(origin+"/routines");
 const routines=opsPage.getByRole("region",{name:"Rotinas e aprovações"});
 await routines.getByText("Agenda Horizonte · v1").waitFor();
 await routines.getByText("Rotina revogada · v1").waitFor();
 assert.equal(seen.slice(opsStart).filter(([,path])=>path==="/api/v1/routines").length,1);
 assert.equal(seen.slice(opsStart).filter(([,path])=>path.endsWith("/occurrences")).length,0);
 await routines.getByRole("button",{name:"Aprovações (1)"}).click();
 await routines.getByText("Rotina Aurora · v1").waitFor();
 assert.equal(await routines.getByText("Agenda Horizonte · v1").count(),0);
 await routines.getByRole("button",{name:"Agendamentos ativos (1)"}).click();
 await routines.getByText("Agenda Horizonte · v1").waitFor();
 assert.equal(await routines.getByText("Rotina Aurora · v1").count(),0);
 await routines.getByRole("button",{name:"Histórico",exact:true}).click();
 await routines.getByText("Nenhuma ocorrência registrada.").waitFor();
 assert.equal(seen.slice(opsStart).filter(([,path])=>path.endsWith("/occurrences")).length,1);
 await opsPage.goto(origin+"/notifications");
 const notices=opsPage.getByRole("region",{name:/Notificações/});
 const visibleNotice=notices.getByText(/Aviso sintético/);
 await visibleNotice.waitFor();
 await notices.getByRole("heading",{name:"Notificações (7 não lidas)"}).waitFor();
 // Preserve the visible snapshot while refreshing; the panel intentionally
 // suppresses focus triggers arriving within 1.5s of its last automatic GET.
 await new Promise(resolve=>setTimeout(resolve,1550));
 let releaseNotice;
 notificationHold=new Promise(resolve=>{releaseNotice=resolve;});
 notificationResponse=503;
 const refreshStarted=opsPage.waitForRequest(r=>r.url()===origin+"/api/v1/notifications");
 await opsPage.evaluate(()=>window.dispatchEvent(new window.Event("focus")));
 await refreshStarted;
 assert.equal(await visibleNotice.isVisible(),true);
 assert.equal(await notices.getByRole("button",{name:"Marcar como lida"}).isEnabled(),false);
 releaseNotice();notificationHold=null;
 await notices.getByText("Não consegui atualizar. Mostrando a última consulta.").waitFor();
 assert.equal(await visibleNotice.isVisible(),true);
 notificationResponse=401;
 await notices.getByRole("button",{name:"Tentar de novo"}).click();
 await notices.getByText("Não consegui consultar suas notificações.").waitFor();
 assert.equal(await visibleNotice.count(),0);
 assert.equal(notificationRequests,3);
 assert.equal(seen.slice(opsStart).filter(([method])=>method==="POST").length,0);
 await ops.close();
 checkOperationalDesks=false;
 results.push("320×568: filtros e histórico de rotinas; notificações preservadas em 503 e descartadas em 401.");
 signedIn=false;
 for(const viewport of [{width:320,height:568},{width:390,height:844},{width:844,height:390},{width:1440,height:900}]){
   const page=await browser.newPage({serviceWorkers:"block",viewport});
   await page.goto(origin+"/missions");
   const login=page.getByRole("link",{name:"Entrar com Google"});
   await login.waitFor();
   assert.equal(await login.getAttribute("href"),"/api/auth/google/start?return=%2Fmissions");
   await page.waitForFunction(()=>{
     const orb=document.querySelector(".premium-login-orb");
     return orb?.tagName==="SPAN"&&window.getComputedStyle(orb).borderRadius==="50%";
   });
   const box=await login.boundingBox();
   assert.ok(box&&box.height>=44&&box.y+box.height<=viewport.height);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
   assert.equal(await page.locator('input[type="password"]').count(),0);
   await page.close();
 }
 console.log(results.join("\n")+"\n401 preserva destino OAuth local; área secundária indisponível não perde rascunho; zero POST não solicitado.");
}finally{await browser?.close();await new Promise(r=>server.close(r));}
