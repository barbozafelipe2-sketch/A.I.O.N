/**
 * STT sob demanda (Fase 08, cap. 9 e cap. 20.1 FASE 08): microfone junto ao
 * composer, fala convertida em TEXTO EDITÁVEL no rascunho — nunca envio
 * automático. Usa a Web Speech API do navegador/sistema; ela pode processar
 * áudio fora do dispositivo. O AION não envia áudio ao seu servidor;
 * sem suporte, a entrada textual é o fallback e o botão fica desabilitado.
 * Sem Live Talk, sem streaming bidirecional, sem sessão de voz separada:
 * o mesmo cérebro e a mesma conversa atendem texto e voz.
 */

export interface RecognitionAlternativeLike {
  transcript: string;
}

export interface RecognitionResultLike {
  isFinal: boolean;
  0: RecognitionAlternativeLike;
  length: number;
}

export interface RecognitionResultEventLike {
  resultIndex: number;
  results: ArrayLike<RecognitionResultLike>;
}

export interface RecognitionErrorEventLike {
  error: string;
}

export interface RecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: RecognitionResultEventLike) => void) | null;
  onerror: ((event: RecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

export type RecognitionCtor = new () => RecognitionLike;

export interface WindowWithSpeechRecognition {
  SpeechRecognition?: RecognitionCtor;
  webkitSpeechRecognition?: RecognitionCtor;
}

export function getSpeechRecognitionCtor(
  win: WindowWithSpeechRecognition,
): RecognitionCtor | null {
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

/** Acesso ao window via globalThis (sem global DOM): este módulo também é
 *  importado pelos testes de contrato sob o tsconfig de servidor, que não
 *  tem a lib DOM. Em navegador, globalThis.window é o próprio window. */
function defaultWindow(): WindowWithSpeechRecognition | undefined {
  const g = globalThis as { window?: unknown };
  return typeof g.window === "object" && g.window !== null
    ? (g.window as WindowWithSpeechRecognition)
    : undefined;
}

export function isSpeechRecognitionSupported(
  win: WindowWithSpeechRecognition | undefined = defaultWindow(),
): boolean {
  return win !== undefined && getSpeechRecognitionCtor(win) !== null;
}

/** Extrai apenas os trechos FINAIS do evento (provisórios não entram no rascunho). */
export function extractFinalTranscript(event: RecognitionResultEventLike): string {
  const parts: string[] = [];
  for (let i = event.resultIndex; i < event.results.length; i += 1) {
    const result = event.results[i];
    if (result && result.isFinal) {
      const part = result[0].transcript.trim();
      if (part) parts.push(part);
    }
  }
  return parts.join(" ");
}

/** Acrescenta a fala ao rascunho existente sem apagar o que já foi digitado. */
export function appendTranscript(draft: string, transcript: string): string {
  const addition = transcript.trim();
  if (!addition) return draft;
  const base = draft.replace(/\s+$/u, "");
  if (!base) return addition;
  return `${base} ${addition}`;
}

export interface SpeechSession {
  /** Retorna false quando não há suporte nativo (fallback = digitar). */
  start: () => boolean;
  stop: () => void;
  isListening: () => boolean;
}

export interface SpeechSessionOptions {
  lang?: string;
  onFinal: (text: string) => void;
  onError?: (error: string) => void;
  onEnd?: () => void;
  ctor?: RecognitionCtor | null;
}

export function createSpeechSession(options: SpeechSessionOptions): SpeechSession {
  const ctor =
    options.ctor !== undefined
      ? options.ctor
      : (() => {
          const win = defaultWindow();
          return win ? getSpeechRecognitionCtor(win) : null;
        })();
  let recognition: RecognitionLike | null = null;
  let listening = false;

  return {
    start() {
      if (!ctor || listening) return false;
      recognition = new ctor();
      recognition.lang = options.lang ?? "pt-BR";
      recognition.interimResults = false;
      recognition.continuous = false;
      recognition.onresult = (event) => {
        const text = extractFinalTranscript(event);
        if (text) options.onFinal(text);
      };
      recognition.onerror = (event) => {
        listening = false;
        options.onError?.(event.error);
      };
      recognition.onend = () => {
        listening = false;
        options.onEnd?.();
      };
      try {
        recognition.start();
      } catch {
        listening = false;
        options.onError?.("start-failed");
        return false;
      }
      listening = true;
      return true;
    },
    stop() {
      recognition?.stop();
    },
    isListening() {
      return listening;
    },
  };
}
