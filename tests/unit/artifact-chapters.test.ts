import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_ASSEMBLY_MAX_BYTES,
  MAX_ARTIFACT_CHAPTERS,
  assembleArtifactChapters,
  isChapterOutlineShape,
  isChapterableFormat,
  parseChapterOutline,
} from "../../src/server/missions/artifact-chapters.js";

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

describe("parseChapterOutline", () => {
  it("accepts a valid outline for a chapterable format", () => {
    expect(parseChapterOutline("docx", JSON.stringify({ chapters: ["Intro", "Meio", "Fim"] })))
      .toEqual({ titles: ["Intro", "Meio", "Fim"] });
  });
  it("rejects direct content, non-chapterable formats and bad shapes", () => {
    expect(parseChapterOutline("docx", JSON.stringify(["p1", "p2"]))).toBeNull();
    expect(parseChapterOutline("csv", JSON.stringify({ chapters: ["a", "b"] }))).toBeNull();
    expect(parseChapterOutline("docx", JSON.stringify({ chapters: ["only"] }))).toBeNull();
    expect(parseChapterOutline("docx", JSON.stringify({ chapters: Array.from({ length: MAX_ARTIFACT_CHAPTERS + 1 }, (_, i) => "c" + i) }))).toBeNull();
    expect(parseChapterOutline("docx", JSON.stringify({ chapters: ["a", 2] }))).toBeNull();
    expect(parseChapterOutline("docx", JSON.stringify({ chapters: ["a", "b"], extra: 1 }))).toBeNull();
    expect(parseChapterOutline("docx", "not json")).toBeNull();
  });
});

describe("isChapterOutlineShape", () => {
  it("distinguishes outline from content", () => {
    expect(isChapterOutlineShape({ chapters: ["a", "b"] })).toBe(true);
    expect(isChapterOutlineShape(["a", "b"])).toBe(false);
    expect(isChapterOutlineShape({ chapters: "ab" })).toBe(false);
    expect(isChapterOutlineShape({ chapters: [], other: 1 })).toBe(false);
    expect(isChapterOutlineShape(null)).toBe(false);
  });
});

describe("assembleArtifactChapters", () => {
  it("concatenates paragraph chapters in order and binds a hash manifest", () => {
    const chapters = [
      { key: "draft_book_ch_1", text: JSON.stringify(["capítulo um a", "capítulo um b"]) },
      { key: "draft_book_ch_2", text: JSON.stringify(["capítulo dois"]) },
    ];
    const { value, manifest } = assembleArtifactChapters("docx", chapters);
    expect(value).toEqual(["capítulo um a", "capítulo um b", "capítulo dois"]);
    expect(manifest.chapters).toEqual(chapters.map((c) => ({
      key: c.key, sha256: sha256(c.text), bytes: Buffer.byteLength(c.text, "utf8"),
    })));
    expect(manifest.consolidatedSha256).toBe(sha256(JSON.stringify(value)));
    expect(manifest.consolidatedBytes).toBe(Buffer.byteLength(JSON.stringify(value), "utf8"));
  });
  it("keeps every paragraph when the total exceeds the codec cap (pptx join fallback)", () => {
    const fifty = (n: number) => JSON.stringify(Array.from({ length: 50 }, (_, i) => `slide ${n}-${i}`));
    const { value } = assembleArtifactChapters("pptx", [
      { key: "a", text: fifty(1) }, { key: "b", text: fifty(2) },
    ]);
    const slides = value as string[];
    expect(slides.length).toBeLessThanOrEqual(80);
    expect(slides.join(" ")).toContain("slide 1-49");
    expect(slides.join(" ")).toContain("slide 2-49");
  });
  it("renames duplicate zip entries deterministically instead of dropping them", () => {
    const { value } = assembleArtifactChapters("zip", [
      { key: "a", text: JSON.stringify([{ name: "notas.txt", text: "um" }]) },
      { key: "b", text: JSON.stringify([{ name: "notas.txt", text: "dois" }]) },
    ]);
    expect(value).toEqual([
      { name: "notas.txt", text: "um" },
      { name: "notas.txt (2)", text: "dois" },
    ]);
  });
  it("fails closed on invalid chapters, formats and oversize assemblies", () => {
    const good = { key: "a", text: JSON.stringify(["x"]) };
    expect(() => assembleArtifactChapters("docx", [good, { key: "b", text: "not json" }]))
      .toThrowError("ARTIFACT_CHAPTER_INVALID");
    expect(() => assembleArtifactChapters("docx", [good, { key: "b", text: JSON.stringify({ wrong: 1 }) }]))
      .toThrowError("ARTIFACT_CHAPTER_INVALID");
    expect(() => assembleArtifactChapters("csv", [good, good])).toThrowError("ARTIFACT_CHAPTER_INVALID");
    expect(() => assembleArtifactChapters("docx", [good])).toThrowError("ARTIFACT_CHAPTER_INVALID");
    const huge = JSON.stringify(["y".repeat(ARTIFACT_ASSEMBLY_MAX_BYTES)]);
    expect(() => assembleArtifactChapters("docx", [
      { key: "a", text: huge }, { key: "b", text: huge },
    ])).toThrowError("ARTIFACT_ASSEMBLY_TOO_LARGE");
  });
  it("marks exactly the paragraph formats and zip as chapterable", () => {
    expect(["docx", "pdf", "pptx", "zip"].every(isChapterableFormat)).toBe(true);
    expect(["csv", "xlsx", "json"].some(isChapterableFormat)).toBe(false);
  });
});
