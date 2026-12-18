import {useSyncExternalStore} from "react";

export type AionVisualState =
  | "idle" | "listening" | "thinking" | "speaking" | "executing"
  | "waiting" | "completed" | "offline" | "error";

const labels = {
  pt: {idle:"Disponível",listening:"Ouvindo",thinking:"Pensando",speaking:"Falando",executing:"Executando",waiting:"Aguardando",completed:"Concluído",offline:"Offline",error:"Indisponível"},
  en: {idle:"Available",listening:"Listening",thinking:"Thinking",speaking:"Speaking",executing:"Working",waiting:"Waiting",completed:"Complete",offline:"Offline",error:"Unavailable"},
  es: {idle:"Disponible",listening:"Escuchando",thinking:"Pensando",speaking:"Hablando",executing:"Ejecutando",waiting:"En espera",completed:"Completado",offline:"Sin conexión",error:"No disponible"},
} satisfies Record<string, Record<AionVisualState,string>>;

const active = new Set<AionVisualState>(["listening","thinking","speaking","executing"]);
const visible = () => typeof document !== "undefined" && document.visibilityState === "visible";
const serverVisible = () => false;
function subscribeVisibility(notify:()=>void) {
  document.addEventListener("visibilitychange",notify);
  return () => document.removeEventListener("visibilitychange",notify);
}
const subscribeIdle = () => () => {};

type Props = {
  /** The caller derives state from the existing UI/backend contract, never timers. */
  state: AionVisualState;
  size?: "compact" | "default" | "hero";
  locale?: string;
  /** Optional more precise text, e.g. “Na fila” for a waiting job. */
  label?: string;
  /** Hide the duplicate label only if the application already displays one. */
  showLabel?: boolean;
  /** Default false. Only one live indicator should announce a given status. */
  announce?: boolean;
};

export function AionOrb({state, size="default", locale="pt", label, showLabel=true, announce=false}:Props) {
  const animated = active.has(state);
  const foreground = useSyncExternalStore(animated ? subscribeVisibility : subscribeIdle, visible, serverVisible);
  const language = locale.toLowerCase().split("-")[0];
  const copy = labels[language==="en" || language==="es" ? language : "pt"][state];
  const present = showLabel || announce;
  return <div className="aion-orb" data-state={state} data-size={size} aria-hidden={!present || undefined}>
    <span className="aion-orb__ring" data-motion={animated && foreground ? "active" : "still"} aria-hidden="true">
      <svg viewBox="0 0 88 88" fill="none" focusable="false">
        <circle className="aion-orb__track" cx="44" cy="44" r="35" />
        <circle className="aion-orb__highlight" cx="44" cy="44" r="35" pathLength="100" />
        <circle className="aion-orb__core" cx="44" cy="44" r="27" />
      </svg>
    </span>
    {present && <span className={showLabel ? "aion-orb__label" : "aion-visually-hidden"} role={announce ? "status" : undefined}>{label ?? copy}</span>}
  </div>;
}
