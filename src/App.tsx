import { useEffect, useState } from "react";
import { RoutineDesk } from "./features/routines/RoutineDesk.js";
import { MissionDesk } from "./features/missions/MissionDesk.js";
import { MissionProofPane } from "./features/missions/MissionProofPane.js";
import { ProjectsPane } from "./features/projects/ProjectsPane.js";
import { PersistentChat } from "./features/chat/PersistentChat.js";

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

function Workspace({userId,csrfToken,missionProofEnabled}:{userId:string;csrfToken:string;missionProofEnabled?:boolean}){
  const [focus,setFocus]=useState<"chat"|"projects"|"missions"|"routines">("chat");
  const inChat=focus==="chat";
  const wide=useWideViewport();
  return <div className="w-full space-y-4">
    <nav aria-label="Área do A.I.O.N." className="flex flex-wrap justify-center gap-3">
      <button type="button" aria-pressed={focus==="chat"} onClick={()=>setFocus("chat")}>Chat</button>
      <button type="button" aria-pressed={focus==="projects"} onClick={()=>setFocus("projects")}>Projetos</button>
      <button type="button" aria-pressed={focus==="missions"} onClick={()=>setFocus("missions")}>Missões</button>
      <button type="button" aria-pressed={focus==="routines"} onClick={()=>setFocus("routines")}>Rotinas</button>
    </nav>
    {/* Referência oficial (cap. 9): no desktop, chat à esquerda e painel de
        missões/rotinas à direita; no celular, o chat é a prioridade e os
        painéis ficam recolhidos atrás da navegação acima (nem montam no
        modo chat — montagem única, sem fetch duplicado). */}
    <div className={inChat&&wide?"grid grid-cols-[minmax(0,1fr)_300px] items-start gap-4":undefined}>
      <div hidden={!inChat}><PersistentChat userId={userId} csrfToken={csrfToken}/></div>
      {inChat&&wide&&<aside aria-label="Painéis de missões e rotinas" className="space-y-4">
        <MissionDesk csrfToken={csrfToken}/>
        <RoutineDesk csrfToken={csrfToken}/>
      </aside>}
    </div>
    {focus==="routines"&&<RoutineDesk csrfToken={csrfToken}/>}
    {focus==="projects"&&<ProjectsPane csrfToken={csrfToken}/>}
    {focus==="missions"&&<><MissionDesk csrfToken={csrfToken}/>{missionProofEnabled&&<MissionProofPane/>}</>}
  </div>;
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

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col items-center justify-center gap-6 px-6 text-center lg:max-w-6xl">
      <div
        aria-hidden
        className="text-6xl font-bold text-sky-400 drop-shadow-[0_0_18px_rgba(56,189,248,0.65)]"
      >
        A
      </div>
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

      {session.kind === "authenticated" && (
        <Workspace key={session.userId} userId={session.userId} csrfToken={session.csrfToken} missionProofEnabled={session.missionProofEnabled} />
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

