import { describe, expect, it } from "vitest";
import {
  appendTranscript,
  createSpeechSession,
  extractFinalTranscript,
  getSpeechRecognitionCtor,
  isSpeechRecognitionSupported,
  type RecognitionLike,
  type RecognitionResultEventLike,
} from "../../src/features/voice/speech-recognition.js";

class FakeRecognition implements RecognitionLike {
  static instances: FakeRecognition[] = [];
  constructor() {
    FakeRecognition.instances.push(this);
  }
  lang = "";
  interimResults = true;
  continuous = true;
  onresult: RecognitionLike["onresult"] = null;
  onerror: RecognitionLike["onerror"] = null;
  onend: RecognitionLike["onend"] = null;
  started = false;
  start() {
    this.started = true;
  }
  stop() {
    this.onend?.();
  }
  abort() {}
  emitFinal(transcript: string) {
    const event: RecognitionResultEventLike = {
      resultIndex: 0,
      results: [{ isFinal: true, length: 1, 0: { transcript } }],
    };
    this.onresult?.(event);
  }
}

describe("STT nativo (Fase 08, cap. 9)", () => {
  it("detects support only when a native constructor exists", () => {
    expect(isSpeechRecognitionSupported({})).toBe(false);
    expect(isSpeechRecognitionSupported({ SpeechRecognition: FakeRecognition })).toBe(true);
    expect(isSpeechRecognitionSupported({ webkitSpeechRecognition: FakeRecognition })).toBe(true);
    expect(getSpeechRecognitionCtor({})).toBeNull();
  });

  it("extracts only final results and appends without erasing the draft", () => {
    const mixed: RecognitionResultEventLike = {
      resultIndex: 0,
      results: [
        { isFinal: false, length: 1, 0: { transcript: "rascunho parcial" } },
        { isFinal: true, length: 1, 0: { transcript: " feche a rotina de amanhã" } },
      ],
    };
    expect(extractFinalTranscript(mixed)).toBe("feche a rotina de amanhã");
    expect(appendTranscript("Quero que você", "feche a rotina")).toBe(
      "Quero que você feche a rotina",
    );
    expect(appendTranscript("", "começo")).toBe("começo");
    expect(appendTranscript("intacto", "  ")).toBe("intacto");
  });

  it("session delivers final speech to the editable draft and stops cleanly", () => {
    const heard: string[] = [];
    let ended = false;
    const session = createSpeechSession({
      ctor: FakeRecognition,
      onFinal: (text) => heard.push(text),
      onEnd: () => {
        ended = true;
      },
    });
    expect(session.start()).toBe(true);
    expect(session.isListening()).toBe(true);
    const fake = FakeRecognition.instances.at(-1);
    fake?.emitFinal("feche a rotina de amanhã");
    expect(heard).toEqual(["feche a rotina de amanhã"]);
    session.stop();
    expect(ended).toBe(true);
    expect(session.isListening()).toBe(false);
  });

  it("without native support start() is false so the UI falls back to typing", () => {
    const session = createSpeechSession({ ctor: null, onFinal: () => {} });
    expect(session.start()).toBe(false);
    expect(session.isListening()).toBe(false);
  });
});
