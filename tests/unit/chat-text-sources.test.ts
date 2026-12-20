import {expect,it} from "vitest";
import {canonicalChatAttachmentIds,validStoredTextQuestion} from "../../src/shared/contracts/chat-text-sources.js";

it("restores opaque, distinct file ids in their original order only",()=>{
  const a="8c36e49a-876c-4dbb-b7dc-8cd9fb253551",b="7e5a265c-1ac6-44cf-9b17-c0cc404041ab";
  expect(canonicalChatAttachmentIds([b,a.toUpperCase()])).toEqual([b,a]);
  expect(canonicalChatAttachmentIds([a,a.toUpperCase()])).toBeNull();
  expect(canonicalChatAttachmentIds([a,"../unsafe"])).toBeNull();
  expect(canonicalChatAttachmentIds([a,b,a,b,a])).toBeNull();
});

it("bounds the separate stored-document question by bytes, not JavaScript length",()=>{
  expect(validStoredTextQuestion("Sobre o texto?")).toBe(true);
  expect(validStoredTextQuestion("🦉".repeat(150))).toBe(true);
  expect(validStoredTextQuestion("🦉".repeat(151))).toBe(false);
  expect(validStoredTextQuestion("  ")).toBe(false);
  expect(validStoredTextQuestion("question\0hidden")).toBe(false);
  expect(validStoredTextQuestion(null)).toBe(false);
});
