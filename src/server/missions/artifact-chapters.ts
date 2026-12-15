// Chaptered artifact drafts for cognitive missions (AION-001, bloco 1/5).
//
// A single cognitive draft call cannot emit a book: its output is capped
// and the prepared tool input had a single 100,000-byte ceiling, so long
// artifacts ended missions as PARTIAL. For the chapterable formats (the
// paragraph formats docx/pdf/pptx and the file-list format zip) the draft
// step may now answer with a chapter OUTLINE instead of content; the
// runtime then replans one cognitive step per chapter — the chapter
// originals stay preserved as ordinary step outputs with checkpoints —
// and the artifact step assembles the final value deterministically from
// the chapter outputs, in plan order, with a manifest binding every
// chapter's sha256/bytes and the consolidated value's sha256. Nothing is
// truncated silently: a chapter that does not parse, a shape mismatch or
// an assembly beyond ARTIFACT_ASSEMBLY_MAX_BYTES fails with a named code.
// The non-chapterable formats (csv/xlsx/json) keep the single-draft path:
// their values have no chapter semantics. Pure only: no database, clock,
// model or mutation authority.

import { createHash } from "node:crypto";
import { utf8Bytes } from "./context-segments.js";

/** Serialized ceiling for one assembled (chaptered) artifact value. Far
 * above the single-draft tool ceiling, still bounded so a mission cannot
 * park an unbounded JSON in a step row; the format codecs impose their
 * own stricter shape limits downstream. */
export const ARTIFACT_ASSEMBLY_MAX_BYTES = 4_000_000;
/** An outline names at most this many chapters (and at least two — a
 * one-chapter "outline" is just a draft that took the wrong shape). */
export const MAX_ARTIFACT_CHAPTERS = 64;

const CHAPTERABLE = ["docx", "pdf", "pptx", "zip"] as const;
export type ChapterableFormat = (typeof CHAPTERABLE)[number];
export function isChapterableFormat(format: string): format is ChapterableFormat {
  return (CHAPTERABLE as readonly string[]).includes(format);
}

export type ArtifactAssemblyManifest = {
  chapters: { key: string; sha256: string; bytes: number }[];
  consolidatedSha256: string;
  consolidatedBytes: number;
};

const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** True when a parsed draft value has the outline shape: an object whose
 * only key is "chapters" holding an array. For every chapterable format
 * (and for csv/xlsx) that shape is never a valid artifact value, so it can
 * be told apart from content unambiguously; json is exempt by design. */
export function isChapterOutlineShape(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "chapters") return false;
  return Array.isArray((value as { chapters: unknown }).chapters);
}

/** Parse a draft step's output as a chapter outline for a chapterable
 * format. Returns null for anything else — direct content, malformed
 * JSON, a non-chapterable format — so the caller falls back to the
 * ordinary single-draft path (where an outline-shaped value for a
 * non-json format is rejected as an invalid draft, not rendered). */
export function parseChapterOutline(format: string, text: string): { titles: string[] } | null {
  if (!isChapterableFormat(format)) return null;
  let value: unknown;
  try { value = JSON.parse(text.trim()); } catch { return null; }
  if (!isChapterOutlineShape(value)) return null;
  const chapters = (value as { chapters: unknown[] }).chapters;
  if (chapters.length < 2 || chapters.length > MAX_ARTIFACT_CHAPTERS) return null;
  const titles: string[] = [];
  for (const chapter of chapters) {
    if (typeof chapter !== "string" || !chapter.trim() || chapter.length > 200) return null;
    titles.push(chapter.trim());
  }
  return { titles };
}

function chapterValue(raw: string): unknown {
  try { return JSON.parse(raw.trim()); } catch { throw Error("ARTIFACT_CHAPTER_INVALID"); }
}

function paragraphChapter(raw: string): string[] {
  const value = chapterValue(raw);
  if (!Array.isArray(value) || value.some((p) => typeof p !== "string")) {
    throw Error("ARTIFACT_CHAPTER_INVALID");
  }
  return value as string[];
}

/** Assemble the artifact value from chapter step outputs, in the order
 * given (plan order). Paragraph formats concatenate chapter paragraph
 * arrays; when the total would exceed the codec's per-format paragraph
 * cap, each chapter's paragraphs are joined into one chapter paragraph —
 * lossless, and chapter count (<= 64) is always under both caps. Zip
 * chapters concatenate file entries; a repeated file name is renamed
 * deterministically ("name (2).txt", "name (3).txt", ...) instead of silently
 * dropping or overwriting an entry. The manifest hashes the RAW chapter
 * texts (the preserved originals) and the serialized consolidated value. */
export function assembleArtifactChapters(
  format: string,
  chapters: readonly { key: string; text: string }[],
  options?: { allowSingleVolumeChapter?: boolean },
): { value: unknown; manifest: ArtifactAssemblyManifest } {
  if (!isChapterableFormat(format)) throw Error("ARTIFACT_CHAPTER_INVALID");
  if (chapters.length < (options?.allowSingleVolumeChapter ? 1 : 2) || chapters.length > MAX_ARTIFACT_CHAPTERS) {
    throw Error("ARTIFACT_CHAPTER_INVALID");
  }
  const manifestChapters = chapters.map((c) => ({
    key: c.key, sha256: hash(c.text), bytes: utf8Bytes(c.text),
  }));
  let value: unknown;
  if (format === "zip") {
    const files: { name: string; text: string }[] = [];
    const occupied = new Set<string>();
    const keyFor = (name: string) => name.normalize("NFC").toLowerCase();
    for (const chapter of chapters) {
      const entries = chapterValue(chapter.text);
      if (!Array.isArray(entries)) throw Error("ARTIFACT_CHAPTER_INVALID");
      for (const entry of entries) {
        if (typeof entry !== "object" || entry === null ||
            typeof (entry as { name: unknown }).name !== "string" ||
            typeof (entry as { text: unknown }).text !== "string") {
          throw Error("ARTIFACT_CHAPTER_INVALID");
        }
        const file = entry as { name: string; text: string };
        const original = file.name.normalize("NFC");
        const extension = /\.(?:txt|md|json)$/i.exec(original)?.[0] ?? "";
        const stem = extension ? original.slice(0, -extension.length) : original;
        let name = original;
        for (let suffix = 2; occupied.has(keyFor(name)); suffix += 1) {
          const marker = " (" + suffix + ")";
          const prefix = stem.slice(0, 200 - marker.length - extension.length)
            .replace(/[\uD800-\uDBFF]$/, "");
          name = prefix + marker + extension;
        }
        occupied.add(keyFor(name));
        files.push({ name, text: file.text });
      }
    }
    value = files;
  } else {
    const cap = format === "pptx" ? 80 : 256;
    const perChapter = chapters.map((c) => paragraphChapter(c.text));
    const flat = perChapter.flat();
    value = flat.length <= cap ? flat : perChapter.map((paragraphs) => paragraphs.join("\n\n"));
  }
  const serialized = JSON.stringify(value);
  const consolidatedBytes = utf8Bytes(serialized);
  if (consolidatedBytes > ARTIFACT_ASSEMBLY_MAX_BYTES) throw Error("ARTIFACT_ASSEMBLY_TOO_LARGE");
  return {
    value,
    manifest: {
      chapters: manifestChapters,
      consolidatedSha256: hash(serialized),
      consolidatedBytes,
    },
  };
}

/** Plan bounded, ordered PDF/DOCX volumes from complete chapters. Limits
 * sit below the codec inspection cap and leave file/rendering overhead.
 * An individual chapter is never cut, discarded or duplicated. */
export function planArtifactVolumes(
  format: string,
  chapters: readonly { key: string; text: string }[],
): string[][] {
  if ((format !== "docx" && format !== "pdf") || !chapters.length ||
      chapters.length > MAX_ARTIFACT_CHAPTERS) throw Error("ARTIFACT_VOLUME_FORMAT");
  const maxVolumeBytes = 384_000;
  const maxVolumes = 32;
  const volumes: string[][] = [];
  let bytes = 2, paragraphs = 0;
  for (const chapter of chapters) {
    const items = paragraphChapter(chapter.text);
    if (!items.length || items.some(item => !item.trim())) throw Error("ARTIFACT_CHAPTER_INVALID");
    const size = utf8Bytes(JSON.stringify(items)) - 1;
    if (size + 2 > maxVolumeBytes) throw Error("ARTIFACT_VOLUME_CHAPTER_LIMIT");
    if (!volumes.length || bytes + size > maxVolumeBytes || paragraphs + items.length > 256) {
      if (volumes.length >= maxVolumes) throw Error("ARTIFACT_VOLUME_COUNT_LIMIT");
      volumes.push([]);
      bytes = 2;
      paragraphs = 0;
    }
    volumes.at(-1)!.push(chapter.key);
    bytes += size;
    paragraphs += items.length;
  }
  return volumes;
}
