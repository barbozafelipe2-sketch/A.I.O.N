import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import {WebPushConsent} from "./WebPushConsent.js";

/**
 * Painel de notificações in-app (Fases 08/09). Lê /api/v1/notifications e
 * marca como lida via POST /:id/read. Web Push é uma opção separada,
 * consentida por dispositivo e desligada por padrão.
 */

const notificationSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(["BRIEFING", "ALERT", "SUGGESTION", "MISSION_PROPOSAL"]),
  dedupeKey: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  critical: z.boolean(),
  readAt: z.string().nullable(),
  createdAt: z.string(),
});
const listSchema = z.object({
  data: z.object({ items: z.array(notificationSchema), unread: z.number().int().nonnegative() }),
});
type NotificationItem = z.infer<typeof notificationSchema>;

const secondary = "rounded-lg border border-slate-500 px-3 py-2 text-white hover:border-sky-300 focus-visible:outline-sky-300";

export function NotificationsPane({csrfToken,onUnread}:{csrfToken:string;onUnread?:(count:number)=>void}) {
  const [snapshot, setSnapshot] = useState<z.infer<typeof listSchema>["data"]>();
  const items = snapshot?.items ?? [];
  const unread = snapshot?.unread ?? 0;
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const flight = useRef<AbortController | null>(null);
  const marking=useRef(new Set<string>());
  const [pendingIds,setPendingIds]=useState<Set<string>>(new Set());
  const alive=useRef(false);

  const load = useCallback(async () => {
    flight.current?.abort();
    const controller = new AbortController();
    flight.current = controller;
    setStatus("loading");
    try {
      const res = await fetch("/api/v1/notifications", {
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]),
      });
      if (!res.ok) {
        if (!controller.signal.aborted && (res.status === 401 || res.status === 403)) {
          setSnapshot(undefined);
          onUnread?.(0);
        }
        throw Error("NOTIFICATIONS_UNAVAILABLE");
      }
      const parsed = listSchema.parse(await res.json());
      if (controller.signal.aborted) return;
      setSnapshot(parsed.data);
      onUnread?.(parsed.data.unread);
      setStatus("ready");
    } catch {
      if (!controller.signal.aborted) setStatus("unavailable");
    }
  }, [onUnread]);

  useEffect(() => {
    alive.current=true;
    let last=0;
    function refresh(){
      if(document.visibilityState!=="visible"||navigator.onLine===false||Date.now()-last<1500||marking.current.size)return;
      last=Date.now();void load();
    }
    refresh();
    document.addEventListener("visibilitychange",refresh);
    window.addEventListener("focus",refresh);
    window.addEventListener("online",refresh);
    const timer=window.setInterval(refresh,60000);
    return ()=>{
      alive.current=false;
      flight.current?.abort();
      document.removeEventListener("visibilitychange",refresh);
      window.removeEventListener("focus",refresh);
      window.removeEventListener("online",refresh);
      window.clearInterval(timer);
    };
  }, [load]);

  async function markRead(item: NotificationItem) {
    if(item.readAt||marking.current.has(item.id))return;
    marking.current.add(item.id);setPendingIds(new Set(marking.current));
    try {
      const res = await fetch(`/api/v1/notifications/${item.id}/read`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "x-csrf-token": csrfToken },
        signal:AbortSignal.timeout(15000),
      });
      if (!res.ok) throw Error("MARK_READ_UNCONFIRMED");
      if(alive.current)await load();
    } catch {
      if(alive.current)await load();
    }finally{
      marking.current.delete(item.id);
      if(alive.current)setPendingIds(new Set(marking.current));
    }
  }

  return (
    <section aria-labelledby="notifications-heading" className="w-full rounded-lg border border-slate-600 p-4 text-left">
      <h2 id="notifications-heading" className="text-lg font-semibold">
        Notificações{unread > 0 ? ` (${unread} não lidas)` : ""}
      </h2>
      <WebPushConsent csrfToken={csrfToken}/>
      {status === "loading" && !snapshot && <p role="status">Carregando notificações…</p>}
      {status === "unavailable" && (
        <>
          <p role="status">{snapshot?"Não consegui atualizar. Mostrando a última consulta.":"Não consegui consultar suas notificações."}</p>
          <button type="button" className={secondary} onClick={() => void load()}>Tentar de novo</button>
        </>
      )}
      {status === "ready" && items.length === 0 && <p role="status">Nenhuma notificação.</p>}
      {items.length > 0 && (
        <ul className="mt-3 space-y-3">
          {items.map((item) => (
            <li key={item.id} className="rounded bg-slate-800 p-3">
              <p className="font-medium">
                {item.critical ? "⚠ " : ""}{item.title}
                {item.readAt === null ? " · nova" : ""}
              </p>
              {item.body && <p className="whitespace-pre-wrap break-words text-sm text-slate-300">{item.body}</p>}
              {item.readAt === null && (
                <button type="button" className={secondary} disabled={status !== "ready" || pendingIds.has(item.id)} onClick={() => void markRead(item)}>Marcar como lida</button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
