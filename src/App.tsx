import {Icon,Avatar,Mark} from "./Visual.js";
import {Overview,useOverview,missionLabels} from "./Overview.js";
import "./console.css";
import { useCallback, useEffect, useState } from "react";
import { RoutineDesk } from "./features/routines/RoutineDesk.js";
import { MissionDesk } from "./features/missions/MissionDesk.js";
import { MissionProofPane } from "./features/missions/MissionProofPane.js";
import { ProjectsPane,MemoryDesk } from "./features/projects/ProjectsPane.js";
import { PersistentChat } from "./features/chat/PersistentChat.js";
import { DiagnosticsPane } from "./features/chat/DiagnosticsPane.js";
import { NotificationsPane } from "./features/notifications/NotificationsPane.js";
import { LibraryPane } from "./features/library/LibraryPane.js";
import { SettingsPane } from "./features/settings/SettingsPane.js";
import { loadSettings, type UserSettings } from "./features/settings/settings-client.js";
import { onServiceWorkerUpdate } from "./features/pwa/register-service-worker.js";

import { readSession, type SessionState } from "./features/session-state.js";

/** Verdadeiro só em telas largas (lg+, 1024px) — usado para montar o painel
 *  lateral do chat apenas onde ele é visível (no celular os painéis nem
 *  montam no modo chat; seguem atrás da navegação, como hoje). */
function useWideViewport():boolean{
  const [wide,setWide]=useState<boolean>(()=>typeof window!=="undefined"&&typeof window.matchMedia==="function"&&window.matchMedia("(min-width: 1024px)").matches);
  useEffect(()=>{
    if(typeof window==="undefined"||typeof window.matchMedia!=="function")return;
    const mq=window.matchMedia("(min-width: 1024px)");
    const onChange=(event:MediaQueryListEvent)=>setWide(event.matches);
    setWide(mq.matches);
    mq.addEventListener("change",onChange);
    return ()=>mq.removeEventListener("change",onChange);
  },[]);
  return wide;
}

const pages={chat:"Chat",missions:"Missões",routines:"Rotinas",memory:"Memória",projects:"Projetos",library:"Biblioteca",settings:"Configurações",help:"Ajuda",alerts:"Notificações"};
type Page=keyof typeof pages;
function Workspace({session}:{session:Extract<SessionState,{kind:"authenticated"}>}){
 const {userId,csrfToken,missionProofEnabled,searchEnabled,exportEnabled,libraryEnabled}=session;
 const [focus,setFocus]=useState<Page>("chat"),[open,toggle]=useState(false);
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
 const wide=useWideViewport(),inChat=focus==="chat";
 const data=useOverview(inChat||focus==="alerts");
 const running=data.jobs?.find(m=>m.status==="RUNNING"||m.status==="RECONCILING")??data.jobs?.[0];
 const alerts=data.jobs?.filter(m=>m.status==="BLOCKED"||m.status==="PAUSED");
 useEffect(()=>{
  function sync(){setOnline(navigator.onLine)}
  function close(e:KeyboardEvent){if(e.key==="Escape")toggle(false)}
  window.addEventListener("online",sync);window.addEventListener("offline",sync);window.addEventListener("keydown",close);
  return ()=>{window.removeEventListener("online",sync);window.removeEventListener("offline",sync);window.removeEventListener("keydown",close)}
 },[]);
 function go(p:Page){setFocus(p);toggle(false)}
 function link(p:Page){return <button key={p} onClick={()=>go(p)} aria-pressed={focus===p}><Icon name={p}/>{pages[p]}{p==="missions"&&!!data.jobs?.length&&<b>{data.jobs.length}</b>}</button>}
 return <main className={"console"+(applyUpdate?" has-update":"")}>
  <header>
   <button aria-label="Menu" className="hamb" aria-expanded={open} onClick={()=>toggle(!open)}><Icon name="menu"/></button>
   <button className="brand" onClick={()=>go("chat")}><Mark/><span>A.I.O.N.<small>Seu Agente Inteligente, Sempre ao Seu Lado</small></span></button>
   <span className="presence"><i className={online?"live":"offline"}/>{online?"Navegador online":"Sem conexão"}</span>
   <button className="profile" onClick={()=>go("settings")} aria-label="Perfil"><Avatar name={name}/><span>{name} ﹀</span></button>
   <button aria-label="Notificações" className={alerts?.length?"notify":""} onClick={()=>go("alerts")}><Icon name="alerts"/></button>
   <button aria-label="Configurações" onClick={()=>go("settings")}><Icon name="settings"/></button>
  </header>
  {applyUpdate&&<div role="status" className="updateBanner"><span>Nova versão do A.I.O.N. disponível.</span><button onClick={()=>applyUpdate()}>Atualizar agora</button></div>}
  {open&&<button aria-label="Fechar menu" className="shade" onClick={()=>toggle(false)}/>}
  <nav aria-label="Área do A.I.O.N." className={open?"opened":""}>
   {link("chat")}{link("missions")}{link("routines")}{link("memory")}{link("projects")}{libraryEnabled&&link("library")}
   <div className="horizon"/>{link("settings")}{link("help")}
   <div className="connection"><i className={online?"live":"offline"}/>{online?"Online":"Offline"}<small>Sessão privada</small></div>
  </nav>
  <div hidden={!inChat} className="chatArea">
   <PersistentChat mission={running?{name:running.title??data.rows?.find(r=>r.id===running.routineId)?.name??"Missão "+running.id.slice(0,6),status:missionLabels[running.status]??running.status,progress:running.progress,done:running.done,total:running.total,running:running.running,waiting:running.waiting,open:()=>go("missions")}:undefined} userId={userId} csrfToken={csrfToken} preferredName={name} locale={locale} searchEnabled={searchEnabled} exportEnabled={exportEnabled}/>
  </div>
  {inChat&&wide&&<Overview data={data} go={go}/>}
  {!inChat&&<div className="desk" key={focus}>
   <button onClick={()=>go("chat")}>← Chat</button><h1>{pages[focus]}</h1>
   {focus==="routines"&&<RoutineDesk csrfToken={csrfToken}/>}
   {focus==="memory"&&<MemoryDesk csrfToken={csrfToken}/>}
   {focus==="projects"&&<ProjectsPane csrfToken={csrfToken} userId={userId} preferredName={name} locale={locale}/>}
   {focus==="library"&&libraryEnabled&&<LibraryPane/>}
   {focus==="missions"&&<><MissionDesk csrfToken={csrfToken}/>{missionProofEnabled&&<MissionProofPane/>}</>}
   {focus==="alerts"&&<><p>{alerts?alerts.length+" missões pausadas ou bloqueadas.":data.jobs===null?"Missões indisponíveis.":"Consultando…"}</p><Overview data={data} go={go}/><NotificationsPane csrfToken={csrfToken}/></>}
   {focus==="settings"&&<SettingsPane csrfToken={csrfToken} onSettings={applyPreferences}/>}
   {focus==="help"&&<><section>Use o clipe para abrir seus arquivos privados. O microfone transcreve sua fala para revisão antes do envio. Em Missões, acompanhe as etapas e pause ou retome uma execução. Para revisar autorizações, abra Rotinas.</section><DiagnosticsPane online={online} goMissions={()=>go("missions")}/></>}
  </div>}
 </main>
}
export default function App() {
  const [session, setSession] = useState<SessionState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/api/session", {
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal,
        });
        const next = await readSession(res);
        if (!controller.signal.aborted) setSession(next);
      } catch {
        if (!controller.signal.aborted) setSession({ kind: "unavailable" });
      }
    })();
    return () => controller.abort();
  }, [attempt]);

  if(session.kind==="authenticated")return <Workspace key={session.userId} session={session}/>;
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col items-center justify-center gap-6 px-6 text-center lg:max-w-6xl">
      <Mark/>
      <h1 className="text-3xl font-semibold tracking-wide">A.I.O.N.</h1>
      <p className="text-sm text-slate-300">Seu Agente Inteligente, Sempre ao Seu Lado</p>

      {session.kind === "loading" && <p className="text-slate-400">Verificando sessão…</p>}

      {session.kind === "anonymous" && (
        <a
          href="/api/auth/google/start"
          className="rounded-lg bg-sky-500 px-5 py-2.5 font-medium text-white shadow-[0_0_16px_rgba(14,165,233,0.45)] transition hover:bg-sky-400"
        >
          Entrar com Google
        </a>
      )}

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
    </main>
  );
}
