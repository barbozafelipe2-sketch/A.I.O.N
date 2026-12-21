import {useCallback, useEffect, useRef, useState} from "react";

type State = {id: string; version: number; part: number; parts: number; phase: "loading" | "ready" | "playing" | "finished" | "error"; message?: string} | null;
type Playback = {id: string; version: number; part: number; parts: number; phase:NonNullable<State>["phase"]; abort: AbortController; audio?: HTMLAudioElement; url?: string};
const errors: Record<string, string> = {
  NARRATION_KEY_MISSING: "A narração não está configurada neste ambiente. Confira o diagnóstico em Ajuda.",
  NARRATION_VOICE_MISSING: "A voz da ElevenLabs não foi selecionada para o AION. Confira o diagnóstico em Ajuda.",
  NARRATION_VOICE_INVALID: "A configuração da voz está incompleta. Confira o diagnóstico em Ajuda.",
  NARRATION_PROVIDER_AUTH: "A ElevenLabs não autorizou a chave configurada. Confira a integração em Ajuda.",
  NARRATION_PROVIDER_VOICE: "A ElevenLabs não encontrou a voz selecionada. Confira o acesso à voz Felipe.",
  NARRATION_STORAGE_UNAVAILABLE: "Não consegui consultar o áudio privado. Não foi feita nova geração sem controle de duplicação.",
  NARRATION_UNAVAILABLE: "A narração está indisponível neste ambiente. Confira Ajuda.",
  NARRATION_MESSAGE_CHANGED: "A resposta mudou enquanto o áudio era preparado. Abra a versão atual.",
  NARRATION_CANCELLED: "A espera pelo áudio foi cancelada.",
  UNAUTHENTICATED: "Confirme seu login para ouvir esta resposta.",
  CSRF_INVALID: "Sua sessão mudou. Atualize o chat antes de tentar ouvir de novo.",
  NOT_FOUND: "A resposta não está mais disponível nesta versão.",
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
  // Keep a real media element mounted in the conversation. Safari must be
  // able to call play() synchronously on the same element from a direct tap.
  const audioRef=useRef<HTMLAudioElement|null>(null);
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
      item.audio.onpause = null;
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
  useEffect(()=>{
    window.addEventListener("pagehide",stop);
    return ()=>window.removeEventListener("pagehide",stop);
  },[stop]);

  function setPlaybackState(item: Playback, phase: NonNullable<State>["phase"], message?: string) {
    item.phase=phase;
    setState({id: item.id, version: item.version, part: item.part, parts: item.parts, phase, message});
  }
  async function play(item: Playback) {
    const audio = item.audio;
    if (!audio || current.current !== item) return;
    try {
      await audio.play();
    } catch (error) {
      if (current.current !== item) return;
      if (error instanceof Error && (error.name === "NotAllowedError"||error.name==="AbortError")) {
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
      if (active.phase === "ready" || active.phase === "finished") {
        if (active.phase === "finished" && active.audio) active.audio.currentTime = 0;
        void play(active);
      } else if(active.phase==="playing"&&active.audio){
        active.audio.pause();active.audio.currentTime=0;setPlaybackState(active,"ready");
      } else stop();
      return;
    }
    const part = state?.id === message.id && state.version === message.version && state.phase === "error" ? state.part : 1;
    await loadPart(message, part);
  }
  async function next(message: {id: string; version: number}) {
    const active = current.current;
    if (!active || active.id !== message.id || active.version !== message.version ||
      active.phase !== "finished" || active.part >= active.parts) return;
    await loadPart(message, active.part + 1);
  }
  async function loadPart(message: {id: string; version: number}, part: number) {
    dispose();
    const item: Playback = {id: message.id, version: message.version, part, parts: part, phase:"loading",abort: new AbortController()};
    current.current = item;
    setPlaybackState(item, "loading");
    const timeout = window.setTimeout(() => item.abort.abort(), 38_000);
    try {
      const response = await fetch("/api/v1/chat/narration", {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect:"error",signal: item.abort.signal,
        headers: {"content-type": "application/json", "x-csrf-token": csrfToken},
        body: JSON.stringify({messageId: message.id, version: message.version, projectId: projectId ?? null, part}),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as {error?: {code?: string}} | null;
        const code = payload?.error?.code ?? "";
        throw new Error(errors[code] ?? (response.status===404?"A rota de narração não está disponível nesta versão publicada.":response.status===401?errors.UNAUTHENTICATED!:response.status === 429 ?
          "Muitas leituras seguidas. Tente daqui a um minuto." : "Narração indisponível no momento."));
      }
      if(response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()!=="audio/mpeg")
        throw Error("A rota de narração não retornou áudio. Confira a versão publicada.");
      const returnedPart = Number(response.headers.get("x-aion-narration-part"));
      const parts = Number(response.headers.get("x-aion-narration-parts"));
      if (returnedPart !== part || !Number.isSafeInteger(parts) || parts < part || parts > 10)
        throw new Error("O serviço não confirmou a parte solicitada.");
      item.parts = parts;
      const blob = await response.blob();
      if (current.current !== item) return;
      if (!blob.size||blob.size>2_400_000) throw new Error("O serviço não retornou um áudio válido.");
      const media=audioRef.current;
      if(!media)throw Error("Não consegui iniciar o leitor de áudio.");
      item.url = URL.createObjectURL(blob.type==="audio/mpeg"?blob:new Blob([blob],{type:"audio/mpeg"}));
      item.audio = media;
      item.audio.onplaying = () => {
        if (current.current === item) setPlaybackState(item, "playing");
      };
      item.audio.onended = () => {if (current.current === item) setPlaybackState(item, "finished");};
      item.audio.onpause = () => {if(current.current===item&&item.phase==="playing"&&!media.ended)setPlaybackState(item,"ready");};
      item.audio.onerror = () => {
        if (current.current !== item) return;
        dispose(); setPlaybackState(item, "error", "Não consegui tocar este áudio.");
      };
      // Ready is a real MP3, not a pending inference or a promise that the
      // device is playing. If async playback is blocked, the same element
      // and bytes remain available for the explicit Play button.
      media.src=item.url;media.load();
      setPlaybackState(item,"ready");
      void play(item);
    } catch (error) {
      if (current.current !== item) return;
      const messageText = item.abort.signal.aborted ? "A espera expirou. O áudio ainda pode estar sendo gerado; toque novamente mais tarde para consultar a mesma parte." :
        error instanceof Error && error.name === "Error" ? error.message : "Narração indisponível no momento.";
      dispose(); setPlaybackState(item, "error", messageText);
    } finally {window.clearTimeout(timeout);}
  }
  return {state, stop, toggle, next,audioRef};
}
