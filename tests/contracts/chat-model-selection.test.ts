import { describe, expect, it } from "vitest";
import { CHAT_MODEL_CATALOG, pinChatModel, readPinnedChatModel } from "../../src/shared/contracts/chat-model-selection.js";

describe("manually selected chat model", () => {
  it.each([
    ["chat", "gemini-3.8-flash", "gemini"], ["work", "gemini-4-hydrogen", "gemini"],
    ["code", "gemini-4-carbon", "gemini"], ["codex", "gpt-6.3-astra", "openai"],
  ])("binds %s to %s", (mode, modelId, provider) => {
    const choice = pinChatModel(mode);
    expect(choice).toEqual({ version: 1, mode, modelId, provider });
    expect(readPinnedChatModel(JSON.parse(JSON.stringify(choice)))).toEqual(choice);
    expect(Object.isFrozen(choice)).toBe(true);
  });

  it("never derives a mode from missing input, an alias, a provider ID or a worker choice", () => {
    for (const input of [undefined, null, "", "low", "Chat", "gemini-3.8-flash", "gpt-6-luna", "sonnet", "opus", "constructor", "__proto__", { mode: "chat" }]) {
      expect(pinChatModel(input)).toBeNull();
    }
  });

  it("rejects corrupted binding instead of dispatching a replacement", () => {
    const saved = pinChatModel("code")!;
    for (const changed of [
      { ...saved, mode: "work" }, { ...saved, modelId: "gemini-4-hydrogen" },
      { ...saved, provider: "openrouter" }, { ...saved, version: 2 },
      { ...saved, fallback: "chat" }, Object.create(saved),
    ]) expect(readPinnedChatModel(changed)).toBeNull();
    expect(Object.isFrozen(CHAT_MODEL_CATALOG.code)).toBe(true);
  });
});
