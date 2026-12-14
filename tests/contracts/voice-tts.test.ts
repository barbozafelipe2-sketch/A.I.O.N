import { describe, expect, it } from "vitest";
import {
  createSpeechPlayer,
  isSpeechSynthesisSupported,
  prepareSpeechText,
  type SynthLike,
  type UtteranceLike,
} from "../../src/features/voice/speech-synthesis.js";

function fakeSynth() {
  const spoken: UtteranceLike[] = [];
  let cancels = 0;
  const synth: SynthLike = {
    speak: (utterance) => {
      spoken.push(utterance);
    },
    cancel: () => {
      cancels += 1;
    },
  };
  return { synth, spoken, cancels: () => cancels };
}

const fakeUtterance = (text: string): UtteranceLike => ({
  text,
  lang: "",
  onend: null,
  onerror: null,
});

describe("TTS nativo (Fase 08, cap. 9)", () => {
  it("prepares spoken text with the approved pronunciation, display text untouched", () => {
    expect(prepareSpeechText("O A.I.O.N. respondeu.")).toBe("O hey-on respondeu.");
    expect(prepareSpeechText("AION pronto")).toBe("hey-on pronto");
    expect(prepareSpeechText("  texto\n com   espaços ")).toBe("texto com espaços");
  });

  it("speaks through the injected synth in pt-BR and stops on demand", () => {
    const { synth, spoken, cancels } = fakeSynth();
    const player = createSpeechPlayer({ synth, createUtterance: fakeUtterance });
    expect(player.speak("O A.I.O.N. terminou a missão.")).toBe(true);
    expect(spoken).toHaveLength(1);
    expect(spoken[0]?.text).toBe("O hey-on terminou a missão.");
    expect(spoken[0]?.lang).toBe("pt-BR");
    player.stop();
    expect(cancels()).toBeGreaterThanOrEqual(2); // speak() cancela a fala anterior + stop()
  });

  it("without native synthesis speak() is false and the UI falls back to text", () => {
    const player = createSpeechPlayer({ synth: null, createUtterance: fakeUtterance });
    expect(player.speak("qualquer texto")).toBe(false);
    expect(isSpeechSynthesisSupported({})).toBe(false);
    expect(isSpeechSynthesisSupported({ speechSynthesis: {} })).toBe(true);
  });
});
