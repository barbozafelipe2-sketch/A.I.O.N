import {diagnosticDeadline} from "./features/chat/diagnostic-deadline.js";
import {clearOfflineDraft,readOfflineDraft,saveOfflineDraft} from "./features/chat/device-draft.js";
import {Icon,Avatar,Mark} from "./Visual.js";
import {Overview,useOverview,missionLabels,hasMissionWorkInFlight} from "./Overview.js";
import "./console.css";
import "./orbital.css";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { PersistentChat } from "./features/chat/PersistentChat.js";
import { loadSettings, type UserSettings } from "./features/settings/settings-client.js";
import { onServiceWorkerUpdate } from "./features/pwa/register-service-worker.js";

import { readSession, type SessionState } from "./features/session-state.js";
import { DeskBoundary } from "./features/navigation/DeskBoundary.js";
import { workspaceLoginHref, workspacePage, workspacePaths, workspaceProjectId, type WorkspacePage } from "./features/navigation/workspace-route.js";

// Keep secondary desks out of the chat entry bundle. The chat itself stays mounted.
const RoutineDesk=lazy(()=>import("./features/routines/RoutineDesk.js").then(m=>({default:m.RoutineDesk})));
const MissionDesk=lazy(()=>import("./features/missions/MissionDesk.js").then(m=>({default:m.MissionDesk})));
const MissionProofPane=lazy(()=>import("./features/missions/MissionProofPane.js").then(m=>({default:m.MissionProofPane})));
const ProjectsPane=lazy(()=>import("./features/projects/ProjectsPane.js").then(m=>({default:m.ProjectsPane})));
const MemoryDesk=lazy(()=>import("./features/projects/ProjectsPane.js").then(m=>({default:m.MemoryDesk})));
const DiagnosticsPane=lazy(()=>import("./features/chat/DiagnosticsPane.js").then(m=>({default:m.DiagnosticsPane})));
const NotificationsPane=lazy(()=>import("./features/notifications/NotificationsPane.js").then(m=>({default:m.NotificationsPane})));
const LibraryPane=lazy(()=>import("./features/library/LibraryPane.js").then(m=>({default:m.LibraryPane})));
const SettingsPane=lazy(()=>import("./features/settings/SettingsPane.js").then(m=>({default:m.SettingsPane})));

function useMedia(query:string):boolean{
  const [wide,setWide]=useState<boolean>(()=>typeof window!=="undefined"&&typeof window.matchMedia==="function"&&window.matchMedia(query).matches);
  useEffect(()=>{
    if(typeof window==="undefined"||typeof window.matchMedia!=="function")return;
    const mq=window.matchMedia(query);
    const onChange=(event:MediaQueryListEvent)=>setWide(event.matches);
    setWide(mq.matches);
    mq.addEventListener("change",onChange);
    return ()=>mq.removeEventListener("change",onChange);
  },[query]);
  return wide;
}

const pages={chat:"Chat",missions:"Missões",routines:"Rotinas",memory:"Memória",projects:"Projetos",library:"Biblioteca",settings:"Configurações",help:"Ajuda",alerts:"Notificações"};
type Page=WorkspacePage;
const mobilePages = ["chat","projects","missions","memory"] as const;
function Workspace({session,localDraftOffer,discardLocalDraft}:{session:Extract<SessionState,{kind:"authenticated"}>;localDraftOffer:string;discardLocalDraft:()=>void}){
 const {userId,csrfToken,missionProofEnabled,searchEnabled,exportEnabled,libraryEnabled}=session;
 const [focus,setFocus]=useState<Page>(()=>workspacePage(window.location)),[open,toggle]=useState(false);
 const [projectId,setProjectId]=useState(()=>workspaceProjectId(window.location.pathname));
 const finder=useRef<HTMLDialogElement>(null);
 const [filter,setFilter]=useState("");
 const [home,setHome]=useState(0);
 const [showActivity,setShowActivity]=useState(true);
 useEffect(()=>{
   const restore=()=>{setFocus(workspacePage(window.location));setProjectId(workspaceProjectId(window.location.pathname));toggle(false);};
   window.addEventListener("popstate",restore);
   return ()=>window.removeEventListener("popstate",restore);
 },[]);
 const [preferences,setPreferences]=useState<UserSettings|null>(null);
 const applyPreferences=useCallback((next:UserSettings)=>{
  setPreferences(current=>!current||next.version>=current.version?next:current);
 },[]);
 useEffect(()=>{
  let request:AbortController|undefined;
  function refresh(){
   if(request||document.visibilityState!=="visible")return;
   const active=new AbortController();
   request=active;
   void loadSettings(active.signal).then(settings=>{
    if(!active.signal.aborted&&settings)applyPreferences(settings);
   }).finally(()=>{if(request===active)request=undefined;});
  }
  refresh();
  window.addEventListener("focus",refresh);
  window.addEventListener("online",refresh);
  document.addEventListener("visibilitychange",refresh);
  return ()=>{
   request?.abort();
   window.removeEventListener("focus",refresh);
   window.removeEventListener("online",refresh);
   document.removeEventListener("visibilitychange",refresh);
  };
 },[applyPreferences]);
 const name=preferences?.preferredName||"Barboza",locale=preferences?.locale;
 const [online,setOnline]=useState(navigator.onLine);
 const [applyUpdate,setApplyUpdate]=useState<(()=>void)|null>(null);
 useEffect(()=>onServiceWorkerUpdate(apply=>setApplyUpdate(()=>apply)),[]);
 const wide=useMedia("(min-width: 1024px)"),panelFits=useMedia("(min-width: 1200px)");
 const inChat=focus==="chat",menuOpen=open&&!wide,activityVisible=inChat&&panelFits&&showActivity;
 const menu=useRef<HTMLElement>(null),menuOpener=useRef<HTMLButtonElement|null>(null);
 const chatArea=useRef<HTMLDivElement>(null),desk=useRef<HTMLDivElement>(null);
 const wasMenuOpen=useRef(false),focusPage=useRef(false);
 const updateBlock=useRef(true),personalUpdateBlock=useRef(true),projectUpdateBlock=useRef(false),updateCheck=useRef<AbortController|null>(null);
 const [updateBlocked,setUpdateBlocked]=useState(true),[updateChecking,setUpdateChecking]=useState(false),[updateNotice,setUpdateNotice]=useState("");
 const syncUpdateBlock=useCallback(()=>{const blocked=personalUpdateBlock.current||projectUpdateBlock.current;updateBlock.current=blocked;setUpdateBlocked(blocked);},[]);
 const trackUpdateBlock=useCallback((blocked:boolean)=>{personalUpdateBlock.current=blocked;syncUpdateBlock();},[syncUpdateBlock]);
 const trackProjectUpdateBlock=useCallback((blocked:boolean)=>{projectUpdateBlock.current=blocked;syncUpdateBlock();},[syncUpdateBlock]);
 useEffect(()=>()=>updateCheck.current?.abort(),[]);
 useEffect(()=>{
  if(wide&&open)toggle(false);
  if(!menuOpen){
   if(wasMenuOpen.current){
    const target=focusPage.current?(inChat?chatArea.current:desk.current):!wide?menuOpener.current:null;
    focusPage.current=false;
    target?.focus({preventScroll:true});
   }
   wasMenuOpen.current=false;return;
  }
  wasMenuOpen.current=true;
  const dialog=menu.current;if(!dialog)return;
  const buttons=()=>Array.from(dialog.querySelectorAll<HTMLButtonElement>("button:not([disabled])"));
  buttons()[0]?.focus();
  const handle=(event:KeyboardEvent)=>{
   if(event.key==="Escape"){event.preventDefault();toggle(false);return;}
   if(event.key!=="Tab")return;
   const items=buttons(),index=items.findIndex(item=>item===document.activeElement);
   if(!items.length){event.preventDefault();return;}
   if(index<0||event.shiftKey&&index===0||!event.shiftKey&&index===items.length-1){
    event.preventDefault();items[event.shiftKey?items.length-1:0]?.focus();
   }
  };
  window.addEventListener("keydown",handle);
  return ()=>window.removeEventListener("keydown",handle);
 },[inChat,menuOpen,open,wide]);
 async function applySafeUpdate(){
  if(!applyUpdate||updateBlock.current||updateCheck.current)return;
  const c=new AbortController();updateCheck.current=c;setUpdateChecking(true);setUpdateNotice("");
  const timer=window.setTimeout(()=>c.abort(),8000);
  try{
   if(await hasMissionWorkInFlight(c.signal)||updateBlock.current){
    setUpdateNotice("Aguarde o trabalho em andamento ou salve o rascunho antes de atualizar.");return;
   }
   if(!c.signal.aborted)applyUpdate();
  }catch{
   setUpdateNotice("Não consegui confirmar se há trabalho em andamento. A atualização foi adiada.");
  }finally{clearTimeout(timer);updateCheck.current=null;setUpdateChecking(false);}
 }
 const data=useOverview(inChat||focus==="alerts");
 const running=data.jobs?.find(m=>m.status==="RUNNING"||m.status==="RECONCILING");
 const alerts=data.jobs?.filter(m=>m.status==="BLOCKED"||m.status==="PAUSED");
 const [unread,setUnread]=useState<number|null>(null);
 useEffect(()=>{
   if(focus==="alerts")return;
   const controller=new AbortController();
   let last=0,busy=false;
   async function refresh(){
     if(controller.signal.aborted||document.hidden||navigator.onLine===false||busy||Date.now()-last<3000)return;
     last=Date.now();busy=true;
     try{
       const res=await fetch("/api/v1/notifications?count=1",{credentials:"same-origin",cache:"no-store",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(12000)])});
       if(!res.ok)throw Error("COUNT_UNAVAILABLE");
       const value=await res.json() as {data?:{unread?:number}};
       const count=value.data?.unread;
       if(!controller.signal.aborted)setUnread(typeof count==="number"&&Number.isSafeInteger(count)&&count>=0?count:null);
     }catch{if(!controller.signal.aborted)setUnread(null);}finally{busy=false;}
   }
   void refresh();
   window.addEventListener("focus",refresh);window.addEventListener("online",refresh);
   document.addEventListener("visibilitychange",refresh);
   const timer=window.setInterval(refresh,90000);
   return()=>{controller.abort();window.removeEventListener("focus",refresh);window.removeEventListener("online",refresh);document.removeEventListener("visibilitychange",refresh);window.clearInterval(timer);};
 },[focus,userId]);
 useEffect(()=>{
  function sync(){setOnline(navigator.onLine)}
  window.addEventListener("online",sync);window.addEventListener("offline",sync);
  return ()=>{window.removeEventListener("online",sync);window.removeEventListener("offline",sync)}
 },[]);
 function go(p:Page){
   if(menuOpen)focusPage.current=true;
   if(p!==focus||projectId)window.history.pushState(null,"",workspacePaths[p]);
   setProjectId(null);setFocus(p);toggle(false);
 }
 function openProject(id:string|null,replace=false){
   const path=id?"/projects/"+id:workspacePaths.projects;
   if(window.location.pathname!==path){
     if(replace)window.history.replaceState(null,"",path);
     else window.history.pushState(null,"",path);
   }
   setProjectId(id);
 }
 function link(p:Page){return <button key={p} onClick={()=>go(p)} aria-pressed={focus===p}><Icon name={p}/>{pages[p]}{p==="alerts"&&!!unread&&<b>{unread}</b>}{p==="missions"&&!!data.jobs?.length&&<b>{data.jobs.length}</b>}</button>}
 return <main className={"console premium-shell"+(applyUpdate?" has-update":"")+(activityVisible?" has-activity":"")}>
  <header inert={menuOpen}>
   <button aria-label="Menu" className="hamb" aria-controls="aion-navigation" aria-expanded={menuOpen} onClick={e=>{menuOpener.current=e.currentTarget;toggle(true);}}><Icon name="menu"/></button>
   <button className="brand" onClick={()=>{go("chat");setHome(n=>n+1);}}><i className="halo" aria-hidden="true"><Mark/></i><span>A.I.O.N.<small>Seu Assistente Pessoal</small></span></button>
   <button className="project-jump" onClick={()=>go("projects")}><Icon name="projects"/>Projetos<Icon name="down"/></button>
   <button className="finder" aria-label="Buscar áreas" onClick={()=>{setFilter("");finder.current?.showModal();}}><Icon name="search"/></button>
   <span className="presence"><i className={online?"live":"offline"}/>{online?"Navegador online":"Sem conexão"}</span>
   <button className="profile" onClick={()=>go("settings")} aria-label="Perfil"><Avatar name={name}/><span>{name} ﹀</span></button>
   <button aria-label={unread===null?"Notificações":`Notificações, ${unread} não lidas`} className={unread?"notify":""} onClick={()=>go("alerts")}><Icon name="alerts"/></button>
   {inChat&&panelFits&&<button aria-controls={activityVisible?"aion-activity":undefined} aria-expanded={activityVisible}
     aria-label={activityVisible?"Recolher atividade":"Mostrar atividade"} onClick={()=>setShowActivity(v=>!v)}><Icon name="missions"/></button>}
   <button aria-label="Configurações" onClick={()=>go("settings")}><Icon name="settings"/></button>
  </header>
  <dialog className="area-search" ref={finder} aria-label="Buscar áreas">
    <form method="dialog"><input type="search" placeholder="Buscar áreas do A.I.O.N." aria-label="Buscar áreas do A.I.O.N." value={filter} onChange={e=>setFilter(e.target.value)}/><button>Fechar</button></form>
    {(Object.keys(pages) as Page[]).filter(p=>(p!=="library"||libraryEnabled)&&pages[p].toLowerCase().includes(filter.trim().toLowerCase())).map(p=>
      <button key={p} onClick={()=>{finder.current?.close();go(p);}}><Icon name={p}/>{pages[p]}</button>)}
  </dialog>
  {applyUpdate&&<div role="status" inert={menuOpen} className="updateBanner"><span>{updateNotice||(updateBlocked?"Nova versão disponível. Termine o envio, a gravação ou o rascunho antes de atualizar.":"Nova versão do A.I.O.N. disponível.")}</span><button type="button" disabled={updateBlocked||updateChecking} onClick={()=>void applySafeUpdate()}>{updateChecking?"Verificando…":"Atualizar agora"}</button></div>}
  {menuOpen&&<button type="button" tabIndex={-1} aria-hidden="true" className="shade" onClick={()=>toggle(false)}/>}
  <nav ref={menu} id="aion-navigation" role={menuOpen?"dialog":undefined} aria-modal={menuOpen||undefined} aria-label="Área do A.I.O.N." className={menuOpen?"opened":""}>
   {menuOpen&&<button type="button" onClick={()=>toggle(false)}>Fechar menu</button>}
   {link("chat")}{link("projects")}{link("missions")}{link("routines")}{link("memory")}{libraryEnabled&&link("library")}
   <div className="horizon"/>{link("alerts")}{link("settings")}{link("help")}
   <button className="account-card" onClick={()=>go("settings")}><Avatar name={name}/><span>{name}<small><i className={online?"live":"offline"}/>{online?"Online":"Offline"}</small></span></button>
  </nav>
  <div ref={chatArea} tabIndex={-1} inert={menuOpen} hidden={!inChat} className="chatArea">
   <PersistentChat active={inChat} runnerSettings={preferences} home={home} navigate={go} mission={running?{name:running.title??data.rows?.find(r=>r.id===running.routineId)?.name??"Missão "+running.id.slice(0,6),status:missionLabels[running.status]??running.status,done:running.done,total:running.total,running:running.running,waiting:running.waiting,open:()=>go("missions")}:undefined} userId={userId} csrfToken={csrfToken} localDraftOffer={localDraftOffer} discardLocalDraft={discardLocalDraft} preferredName={name} locale={locale} searchEnabled={searchEnabled} exportEnabled={exportEnabled} onUpdateBlockedChange={trackUpdateBlock}/>
  </div>
  {activityVisible&&<div className="activity-slot" id="aion-activity"><Overview data={data} go={go} libraryAccount={libraryEnabled?userId:undefined}/></div>}
  {!inChat&&<div ref={desk} tabIndex={-1} inert={menuOpen} className="desk" key={focus}>
   <button className="desk-back" onClick={()=>go("chat")}><Icon name="back"/>Chat</button><h1>{pages[focus]}</h1>
   <DeskBoundary key={focus} returnToChat={()=>go("chat")}><Suspense fallback={<p role="status">Carregando área…</p>}>
   {focus==="routines"&&<RoutineDesk csrfToken={csrfToken}/>}
   {focus==="memory"&&<MemoryDesk csrfToken={csrfToken}/>}
   {focus==="projects"&&<ProjectsPane projectId={projectId} openProject={openProject} onUpdateBlockedChange={trackProjectUpdateBlock} csrfToken={csrfToken} userId={userId} preferredName={name} locale={locale}/>}
   {focus==="library"&&(libraryEnabled?<LibraryPane/>:<p>Biblioteca indisponível nesta sessão.</p>)}
   {focus==="missions"&&<><MissionDesk csrfToken={csrfToken}/>{missionProofEnabled&&<MissionProofPane/>}</>}
   {focus==="alerts"&&<><p>{alerts?alerts.length+" missões pausadas ou bloqueadas.":data.jobs===null?"Missões indisponíveis.":"Consultando…"}</p><Overview data={data} go={go}/><NotificationsPane csrfToken={csrfToken} onUnread={setUnread}/></>}
   {focus==="settings"&&<SettingsPane csrfToken={csrfToken} onSettings={applyPreferences}/>}
   {focus==="help"&&<><section className="help-guide">
    <p><Icon name="clip"/>Use o clipe para abrir seus arquivos privados.</p>
    <p><Icon name="mic"/>O navegador ou sistema pode processar o áudio fora deste aparelho. O A.I.O.N. só recebe o texto quando você envia a mensagem.</p>
    <p><Icon name="missions"/>Em Missões, acompanhe as etapas e pause ou retome uma execução.</p>
    <p><Icon name="routines"/>Para revisar autorizações, abra Rotinas.</p>
   </section><DiagnosticsPane online={online} goMissions={()=>go("missions")}/></>}
   </Suspense></DeskBoundary>
  </div>}
  <div className="premium-mobile-tabs" role="navigation" aria-label="Navegação principal" inert={menuOpen}>
   {mobilePages.map(p=><button type="button" key={p} onClick={()=>go(p)} aria-current={focus===p?"page":undefined}><Icon name={p}/><span>{pages[p]}</span></button>)}
   <button type="button" aria-controls="aion-navigation" aria-expanded={menuOpen}
     aria-current={mobilePages.some(page=>page===focus)?undefined:"page"}
     onClick={e=>{menuOpener.current=e.currentTarget;toggle(true);}}><Icon name="menu"/><span>Mais</span></button>
  </div>
 </main>
}
export default function App() {
  const [session, setSession] = useState<SessionState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [offlineDraft,setOfflineDraft]=useState("");
  const [savedDraft,setSavedDraft]=useState(()=>{try{return readOfflineDraft(sessionStorage);}catch{return "";}});
  const [draftNotice,setDraftNotice]=useState("");
  function discardLocalDraft(){
    setOfflineDraft("");setSavedDraft("");
    try{clearOfflineDraft(sessionStorage);}catch{/* storage access can be denied */}
  }
  function keepLocalDraft(){
    try{
      if(saveOfflineDraft(sessionStorage,offlineDraft)){
        setSavedDraft(offlineDraft);setDraftNotice("Rascunho salvo nesta aba por até 12 horas. Nada foi enviado.");return;
      }
    }catch{/* storage access can be denied */}
    setDraftNotice("Não consegui salvar nesta aba. Copie o rascunho antes de sair.");
  }
  const [offline,setOffline]=useState(()=>navigator.onLine===false);
  useEffect(()=>{
    const update=()=>setOffline(navigator.onLine===false);
    window.addEventListener("online",update);
    window.addEventListener("offline",update);
    return()=>{window.removeEventListener("online",update);window.removeEventListener("offline",update);};
  },[]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const next=await diagnosticDeadline(async signal=>{
          const res=await fetch("/api/session",{credentials:"same-origin",cache:"no-store",signal});
          return readSession(res);
        },controller.signal,10000);
        if (!controller.signal.aborted) setSession(next);
      } catch {
        if (!controller.signal.aborted) setSession({ kind: "unavailable" });
      }
    })();
    return () => controller.abort();
  }, [attempt]);

  if(session.kind==="authenticated")return <Workspace key={session.userId} session={session} localDraftOffer={offlineDraft||savedDraft} discardLocalDraft={discardLocalDraft}/>;
  return (
    <main className="premium-login mx-auto w-full text-center">
      <div className="premium-login-content">
        <span className="premium-login-orb halo" aria-hidden="true"><Mark/></span>
        <h1 className="login-wordmark">A.I.O.N.</h1>

        {session.kind === "loading" && <p className="text-slate-400">Verificando sessão…</p>}

        {session.kind === "anonymous" && (
          <a
            href={workspaceLoginHref(window.location)}
            className="premium-login-action"
          >
            Entrar com Google
          </a>
        )}

        {(offline||offlineDraft||savedDraft)&&session.kind!=="anonymous"&&<section aria-label="Rascunho offline" className="w-full rounded-xl border border-slate-600 p-3">
          <p>Rascunho desta tela. Sem sessão confirmada, o histórico privado não fica disponível e nada será enviado.</p>
          <label className="block text-left" htmlFor="offline-draft">Rascunho offline</label>
          <textarea id="offline-draft" className="w-full rounded border border-slate-600 bg-slate-900 p-3"
            rows={4} value={offlineDraft} maxLength={12000} onChange={e=>setOfflineDraft(e.target.value)}/>
          {offlineDraft&&<button type="button" className="underline" onClick={keepLocalDraft}>Salvar rascunho nesta aba</button>}
          {savedDraft&&<div className="flex gap-3">
            {!offlineDraft&&<button type="button" className="underline" onClick={()=>setOfflineDraft(savedDraft)}>Restaurar rascunho</button>}
            <button type="button" className="underline" onClick={discardLocalDraft}>Apagar rascunho desta aba</button>
          </div>}
          <p>Salve só se confiar neste aparelho. Um rascunho salvo não é enviado nem sincronizado.</p>
          {draftNotice&&<p role="status">{draftNotice}</p>}
        </section>}

        {session.kind === "unavailable" && (
          <section aria-label="Estado da sessão">
            <p role="status" className="text-amber-300">Não consegui verificar sua sessão. Tente de novo.</p>
            <button
              type="button"
              className="mt-3 rounded-lg border border-slate-500 px-4 py-2 text-white"
              onClick={() => {
                setSession({ kind: "loading" });
                setAttempt(previous => previous + 1);
              }}
            >Tentar de novo</button>
          </section>
        )}
      </div>
    </main>
  );
}
