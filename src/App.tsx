import { useEffect, useState } from "react";
import { PersistentChat } from "./features/chat/PersistentChat.js";

interface SessionState {
  kind: "loading" | "anonymous" | "authenticated" | "unavailable";
  email?: string | null;
  userId?: string;
  csrfToken?: string;
}

/**
 * Fase 01 foundation shell. Deliberately minimal: it proves the build, the
 * login entry point and the session read. Chat, missions, routines and
 * memory panels are Fase 02/08 deliverables and are NOT faked here.
 */
export default function App() {
  const [session, setSession] = useState<SessionState>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/session", { credentials: "same-origin" });
        if (cancelled) return;
        if (res.status === 200) {
          const body = (await res.json()) as {
            data: { user: { id: string; email: string | null }; csrfToken: string };
          };
          setSession({ kind: "authenticated", email: body.data.user.email, userId: body.data.user.id, csrfToken: body.data.csrfToken });
        } else if (res.status === 401) {
          setSession({ kind: "anonymous" });
        } else {
          setSession({ kind: "unavailable" });
        }
      } catch {
        if (!cancelled) setSession({ kind: "unavailable" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col items-center justify-center gap-6 px-6 text-center">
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

      {session.kind === "authenticated" && session.userId && session.csrfToken && (
        <PersistentChat key={session.userId} userId={session.userId} csrfToken={session.csrfToken} />
      )}

      {session.kind === "unavailable" && (
        <p className="text-amber-300">
          Fundação instalada. O login ativa após a homologação da Fase 00.
        </p>
      )}
    </main>
  );
}
