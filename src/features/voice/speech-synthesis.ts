/**
 * TTS sob demanda (Fase 08, cap. 9 e cap. 20.1 FASE 08): botão de leitura
 * das respostas do agente, usando a síntese nativa do dispositivo quando
 * disponível. Sem suporte, o botão some/desabilita e a leitura em texto
 * permanece — fallback é a própria conversa escrita. Sem Live Talk.
 *
 * A pronúncia falada da sigla segue o README do repositório ("hey-on"):
 * apenas no TEXTO FALADO; o texto exibido nunca é alterado.
 */

export interface UtteranceLike {
  text: string;
  lang: string;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}

export interface SynthLike {
  speak: (utterance: UtteranceLike) => void;
  cancel: () => void;
}

export function prepareSpeechText(text: string): string {
  return text
    .replace(/A\.I\.O\.N\.?/g, "hey-on")
    .replace(/\bAION\b/g, "hey-on")
    .replace(/\s+/g, " ")
    .trim();
}

/** Acesso aos globais do navegador via globalThis (sem lib DOM): este
 *  módulo também é importado pelos testes de contrato sob o tsconfig de
 *  servidor. Em navegador, globalThis expõe speechSynthesis e o construtor
 *  de utterance diretamente. */
function browserGlobals(): {
  speechSynthesis?: unknown;
  SpeechSynthesisUtterance?: new (text: string) => UtteranceLike;
} {
  return globalThis as {
    speechSynthesis?: unknown;
    SpeechSynthesisUtterance?: new (text: string) => UtteranceLike;
  };
}

export function isSpeechSynthesisSupported(
  win: { speechSynthesis?: unknown } | undefined = browserGlobals(),
): boolean {
  return win !== undefined && typeof win.speechSynthesis === "object" && win.speechSynthesis !== null;
}

export interface SpeechPlayer {
  /** Retorna false quando não há síntese nativa (fallback = texto). */
  speak: (text: string, options?: { lang?: string; onEnd?: () => void }) => boolean;
  stop: () => void;
}

export interface SpeechPlayerDeps {
  synth?: SynthLike | null;
  createUtterance?: (text: string) => UtteranceLike;
}

function defaultSynth(): SynthLike | null {
  const candidate = browserGlobals().speechSynthesis;
  if (typeof candidate !== "object" || candidate === null) return null;
  const synth = candidate as {
    speak: (utterance: unknown) => void;
    cancel: () => void;
  };
  return {
    speak: (utterance) => synth.speak(utterance),
    cancel: () => synth.cancel(),
  };
}

function defaultUtterance(text: string): UtteranceLike {
  const Ctor = browserGlobals().SpeechSynthesisUtterance;
  if (!Ctor) throw new Error("SpeechSynthesisUtterance unavailable");
  return new Ctor(text);
}

export function createSpeechPlayer(deps: SpeechPlayerDeps = {}): SpeechPlayer {
  const synth = deps.synth !== undefined ? deps.synth : defaultSynth();
  const createUtterance = deps.createUtterance ?? defaultUtterance;

  return {
    speak(text, options) {
      const prepared = prepareSpeechText(text);
      if (!synth || !prepared) return false;
      synth.cancel();
      const utterance = createUtterance(prepared);
      utterance.lang = options?.lang ?? "pt-BR";
      utterance.onend = () => options?.onEnd?.();
      utterance.onerror = () => options?.onEnd?.();
      synth.speak(utterance);
      return true;
    },
    stop() {
      synth?.cancel();
    },
  };
}
