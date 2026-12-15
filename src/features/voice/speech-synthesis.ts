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

/** Short native utterances avoid truncation on engines with long-utterance
 * limits. Prefer a sentence/word boundary and never split a surrogate pair. */
export function splitSpeechText(text:string):string[]{
  const maxChars=220;
  const chunks:string[]=[];
  for(let offset=0;offset<text.length;){
    let end=Math.min(text.length,offset+maxChars);
    if(end<text.length){
      const split=Math.max(text.lastIndexOf(". ",end-1),text.lastIndexOf("? ",end-1),text.lastIndexOf("! ",end-1));
      const space=text.lastIndexOf(" ",end-1);
      if(split>=offset+Math.floor(maxChars/2))end=split+1;
      else if(space>offset)end=space+1;
      if(/[\uD800-\uDBFF]/.test(text.charAt(end-1)))end--;
    }
    chunks.push(text.slice(offset,end).trim());
    offset=end;
  }
  return chunks.filter(Boolean);
}

export function createSpeechPlayer(deps: SpeechPlayerDeps = {}): SpeechPlayer {
  const synth = deps.synth !== undefined ? deps.synth : defaultSynth();
  const createUtterance = deps.createUtterance ?? defaultUtterance;
  let generation=0;
  let current:UtteranceLike|null=null;

  function stop(){
    generation++;
    current=null;
    synth?.cancel();
  }
  return {
    speak(text, options) {
      const prepared=prepareSpeechText(text);
      if(!synth||!prepared)return false;
      stop();
      const token=generation,parts=splitSpeechText(prepared);
      let index=0;
      const next=():boolean=>{
        if(token!==generation)return false;
        const part=parts[index++];
        if(!part){current=null;options?.onEnd?.();return true;}
        try{
          const utterance=createUtterance(part);
          utterance.lang=options?.lang??"pt-BR";
          current=utterance;
          utterance.onend=()=>{
            if(token===generation&&current===utterance){current=null;next();}
          };
          utterance.onerror=()=>{
            if(token===generation&&current===utterance){current=null;generation++;options?.onEnd?.();}
          };
          synth.speak(utterance);
          return true;
        }catch{
          current=null;generation++;
          if(index>1)options?.onEnd?.();
          return false;
        }
      };
      return next();
    },
    stop,
  };
}
