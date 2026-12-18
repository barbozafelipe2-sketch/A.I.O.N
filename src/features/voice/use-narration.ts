import {useCallback, useEffect, useRef, useState} from "react";

type State = {id: string; phase: "loading" | "ready" | "playing" | "error"; message?: string} | null;
type Playback = {id: string; abort: AbortController; audio?: HTMLAudioElement; url?: string};
const errors: Record<string, string> = {
  NARRATION_TOO_LONG: "Esta resposta é longa demais para narrar de uma vez.",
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

  async function play(item: Playback) {
    const audio = item.audio;
    if (!audio || current.current !== item) return;
    try {
      await audio.play();
    } catch (error) {
      if (current.current !== item) return;
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        setState({id: item.id, phase: "ready"});
      } else {
        dispose();
        setState({id: item.id, phase: "error", message: "Não consegui tocar este áudio."});
      }
    }
  }
  async function toggle(message: {id: string; version: number}) {
    const active = current.current;
    if (active?.id === message.id) {
      if (state?.phase === "ready") void play(active);
      else stop();
      return;
    }
    dispose();
    const item: Playback = {id: message.id, abort: new AbortController()};
    current.current = item;
    setState({id: message.id, phase: "loading"});
    const timeout = window.setTimeout(() => item.abort.abort(), 38_000);
    try {
      const response = await fetch("/api/v1/chat/narration", {
        method: "POST", credentials: "same-origin", cache: "no-store", signal: item.abort.signal,
        headers: {"content-type": "application/json", "x-csrf-token": csrfToken},
        body: JSON.stringify({messageId: message.id, version: message.version, projectId: projectId ?? null}),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as {error?: {code?: string}} | null;
        const code = payload?.error?.code ?? "";
        throw new Error(errors[code] ?? (response.status === 429 ?
          "Muitas leituras seguidas. Tente daqui a um minuto." : "Narração indisponível no momento."));
      }
      const blob = await response.blob();
      if (current.current !== item) return;
      if (blob.type !== "audio/mpeg" || !blob.size) throw new Error("O serviço não retornou um áudio válido.");
      item.url = URL.createObjectURL(blob);
      item.audio = new Audio(item.url);
      item.audio.onplaying = () => {
        if (current.current === item) setState({id: message.id, phase: "playing"});
      };
      item.audio.onended = () => {if (current.current === item) stop();};
      item.audio.onerror = () => {
        if (current.current !== item) return;
        dispose(); setState({id: message.id, phase: "error", message: "Não consegui tocar este áudio."});
      };
      // If Safari rejects async autoplay, keep the same audio ready for a direct tap.
      void play(item);
    } catch (error) {
      if (current.current !== item) return;
      const messageText = item.abort.signal.aborted ? "A narração demorou. Tente ouvir de novo daqui a pouco." :
        error instanceof Error && error.name === "Error" ? error.message : "Narração indisponível no momento.";
      dispose(); setState({id: message.id, phase: "error", message: messageText});
    } finally {window.clearTimeout(timeout);}
  }
  return {state, stop, toggle};
}
