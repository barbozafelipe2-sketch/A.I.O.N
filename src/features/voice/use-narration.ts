import {useCallback, useEffect, useRef, useState} from "react";

type State = {id: string; version: number; part: number; parts: number; phase: "loading" | "ready" | "playing" | "finished" | "error"; message?: string} | null;
type Playback = {id: string; version: number; part: number; parts: number; abort: AbortController; audio?: HTMLAudioElement; url?: string};
const errors: Record<string, string> = {
  NARRATION_KEY_MISSING: "A narração não está configurada neste ambiente. Confira o diagnóstico em Ajuda.",
  NARRATION_VOICE_INVALID: "A configuração da voz está incompleta. Confira o diagnóstico em Ajuda.",
  NARRATION_TOO_LONG: "Esta resposta excede o limite de narração em partes.",
  NARRATION_PART_NOT_FOUND: "Esta parte da resposta não está disponível.",
  NARRATION_PENDING: "Este áudio já está sendo gerado. Aguarde um pouco e toque em Ouvir de novo.",
  NARRATION_UNCERTAIN: "Não consegui confirmar a geração deste áudio. Não vou cobrar uma nova tentativa automaticamente.",
  NARRATION_REJECTED: "O serviço de voz recusou a geração. Confira a chave ou a cota da ElevenLabs.",
  NARRATION_TEXT_UNAVAILABLE: "Esta resposta não está disponível para narração.",
};

export function useNarration(scope: {userId: string; projectId?: string; csrfToken: string}) {
  const {userId, projectId, csrfToken} = scope;
  const current = useRef<Playback | null>(null);
  const [state, setState] = useState<State>(null);
  const dispose = useCallback(() => {
    const item = current.current;
    current.current = null;
    if (!item) return;
    item.abort.abort();
    if (item.audio) {
      item.audio.onplaying = null;
      item.audio.onended = null;
      item.audio.onerror = null;
      item.audio.pause();
      item.audio.removeAttribute("src");
      item.audio.load();
    }
    if (item.url) URL.revokeObjectURL(item.url);
  }, []);
  const stop = useCallback(() => {dispose(); setState(null);}, [dispose]);
  useEffect(() => {
    setState(null);
    return dispose;
  }, [userId, projectId, dispose]);

  function setPlaybackState(item: Playback, phase: NonNullable<State>["phase"], message?: string) {
    setState({id: item.id, version: item.version, part: item.part, parts: item.parts, phase, message});
  }
  async function play(item: Playback) {
    const audio = item.audio;
    if (!audio || current.current !== item) return;
    try {
      await audio.play();
    } catch (error) {
      if (current.current !== item) return;
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        setPlaybackState(item, "ready");
      } else {
        dispose();
        setPlaybackState(item, "error", "Não consegui tocar este áudio.");
      }
    }
  }
  async function toggle(message: {id: string; version: number}) {
    const active = current.current;
    if (active?.id === message.id && active.version === message.version) {
      if (state?.phase === "ready" || state?.phase === "finished") {
        if (state.phase === "finished" && active.audio) active.audio.currentTime = 0;
        void play(active);
      } else stop();
      return;
    }
    const part = state?.id === message.id && state.version === message.version && state.phase === "error" ? state.part : 1;
    await loadPart(message, part);
  }
  async function next(message: {id: string; version: number}) {
    const active = current.current;
    if (!active || active.id !== message.id || active.version !== message.version ||
      state?.phase !== "finished" || active.part >= active.parts) return;
    await loadPart(message, active.part + 1);
  }
  async function loadPart(message: {id: string; version: number}, part: number) {
    dispose();
    const item: Playback = {id: message.id, version: message.version, part, parts: part, abort: new AbortController()};
    current.current = item;
    setPlaybackState(item, "loading");
    const timeout = window.setTimeout(() => item.abort.abort(), 38_000);
    try {
      const response = await fetch("/api/v1/chat/narration", {
        method: "POST", credentials: "same-origin", cache: "no-store", signal: item.abort.signal,
        headers: {"content-type": "application/json", "x-csrf-token": csrfToken},
        body: JSON.stringify({messageId: message.id, version: message.version, projectId: projectId ?? null, part}),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as {error?: {code?: string}} | null;
        const code = payload?.error?.code ?? "";
        throw new Error(errors[code] ?? (response.status === 429 ?
          "Muitas leituras seguidas. Tente daqui a um minuto." : "Narração indisponível no momento."));
      }
      const returnedPart = Number(response.headers.get("x-aion-narration-part"));
      const parts = Number(response.headers.get("x-aion-narration-parts"));
      if (returnedPart !== part || !Number.isSafeInteger(parts) || parts < part || parts > 10)
        throw new Error("O serviço não confirmou a parte solicitada.");
      item.parts = parts;
      const blob = await response.blob();
      if (current.current !== item) return;
      if (blob.type !== "audio/mpeg" || !blob.size) throw new Error("O serviço não retornou um áudio válido.");
      item.url = URL.createObjectURL(blob);
      item.audio = new Audio(item.url);
      item.audio.onplaying = () => {
        if (current.current === item) setPlaybackState(item, "playing");
      };
      item.audio.onended = () => {if (current.current === item) setPlaybackState(item, "finished");};
      item.audio.onerror = () => {
        if (current.current !== item) return;
        dispose(); setPlaybackState(item, "error", "Não consegui tocar este áudio.");
      };
      // If Safari rejects async autoplay, keep the same audio ready for a direct tap.
      void play(item);
    } catch (error) {
      if (current.current !== item) return;
      const messageText = item.abort.signal.aborted ? "A narração demorou. Tente ouvir de novo daqui a pouco." :
        error instanceof Error && error.name === "Error" ? error.message : "Narração indisponível no momento.";
      dispose(); setPlaybackState(item, "error", messageText);
    } finally {window.clearTimeout(timeout);}
  }
  return {state, stop, toggle, next};
}
