import { describe, expect, it } from "vitest";
import {
  buildGreeting,
  greetingStorageKey,
  markGreetingShown,
  shouldShowGreeting,
  type KeyValueStorage,
} from "../../src/features/chat/greeting.js";

function memoryStorage(): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe("saudação com nome preferido (Fase 08, cap. 9)", () => {
  it("uses the approved default and honors a configured preferred name", () => {
    expect(buildGreeting()).toBe("E aí, Barboza! Como posso ajudar hoje?");
    expect(buildGreeting("  Felipe ")).toBe("E aí, Felipe! Como posso ajudar hoje?");
    expect(buildGreeting("   ")).toBe("E aí, Barboza! Como posso ajudar hoje?");
    expect(buildGreeting(null)).toBe("E aí, Barboza! Como posso ajudar hoje?");
  });

  it("deduplicates per logical opening and per user", () => {
    const storage = memoryStorage();
    expect(shouldShowGreeting(storage, "user-1")).toBe(true);
    markGreetingShown(storage, "user-1");
    expect(shouldShowGreeting(storage, "user-1")).toBe(false);
    expect(shouldShowGreeting(storage, "user-2")).toBe(true);
    expect(greetingStorageKey("user-1")).not.toBe(greetingStorageKey("user-2"));
  });

  it("storage failures never hide the greeting nor throw", () => {
    const broken: KeyValueStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(shouldShowGreeting(broken, "user-1")).toBe(true);
    expect(() => markGreetingShown(broken, "user-1")).not.toThrow();
  });
});
