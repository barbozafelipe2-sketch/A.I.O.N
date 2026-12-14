import { describe, expect, it } from "vitest";
import { exportKind, exportValue } from "../../src/server/artifacts/chat-export";

const messageId = "33333333-3333-4333-8333-333333333333";

describe("chat export formats (Fase 07)", () => {
  it("offers every format the codec produces", () => {
    expect(exportKind.options).toEqual(["docx", "pdf", "json", "xlsx", "csv", "pptx", "zip"]);
  });

  it("keeps the original shapes for docx, pdf, json and zip", () => {
    expect(exportValue("docx", messageId, "ola")).toEqual(["ola"]);
    expect(exportValue("pdf", messageId, "ola")).toEqual(["ola"]);
    expect(exportValue("json", messageId, "ola")).toEqual({ messageId, text: "ola" });
    expect(exportValue("zip", messageId, "ola")).toEqual([{ name: "resposta.txt", text: "ola" }]);
  });

  it("shapes xlsx as one row per line and csv as a single Texto column over the same rows", () => {
    const text = "linha um\nlinha dois\n\nlinha quatro";
    expect(exportValue("xlsx", messageId, text)).toEqual([["linha um"], ["linha dois"], [""], ["linha quatro"]]);
    expect(exportValue("csv", messageId, text)).toEqual({
      columns: ["Texto"],
      rows: [["linha um"], ["linha dois"], [""], ["linha quatro"]],
    });
  });

  it("splits long lines across xlsx rows without dropping content", () => {
    const text = "x".repeat(40_000);
    const rows = exportValue("xlsx", messageId, text) as string[][];
    expect(rows.length).toBe(2);
    expect(rows.every(r => r[0]!.length <= 32_767)).toBe(true);
    expect(rows.map(r => r[0]).join("")).toBe(text);
  });

  it("packs many short lines into full cells under the row cap", () => {
    const text = Array.from({ length: 20_000 }, () => "ab").join("\n");
    const rows = exportValue("xlsx", messageId, text) as string[][];
    expect(rows.length).toBeLessThanOrEqual(10_000);
    expect(rows.map(r => r[0]).join("\n")).toBe(text);
  });

  it("shapes pptx as bounded slides and refuses text beyond the slide budget", () => {
    const slides = exportValue("pptx", messageId, "a".repeat(2_000)) as string[];
    expect(slides.length).toBeGreaterThan(1);
    expect(slides.every(s => s.length <= 800)).toBe(true);
    expect(slides.join("")).toBe("a".repeat(2_000));
    expect(() => exportValue("pptx", messageId, "a".repeat(80 * 800 + 1))).toThrow("EXPORT_LIMIT");
  });
  it("preserves blank lines when dense text is packed into spreadsheet cells", () => {
    const text = "\n\n" + "ab\n".repeat(15_000) + "\n";
    const rows = exportValue("xlsx", messageId, text) as string[][];
    expect(rows.map(r => r[0]).join("\n")).toBe(text);
  });

  it("keeps emoji intact at both slide and spreadsheet boundaries", () => {
    const text = "x".repeat(32_766) + "🏛️";
    const rows = exportValue("xlsx", messageId, text) as string[][];
    expect(rows[1]?.[0]).toBe("🏛️");
    expect(rows.map(r => r[0]).join("")).toBe(text);

    const presentation = "x".repeat(799) + "🏛️\n\n" + "y".repeat(12);
    const slides = exportValue("pptx", messageId, presentation) as string[];
    expect(slides[1]?.startsWith("🏛️")).toBe(true);
    expect(slides.join("")).toBe(presentation);
  });

  it("keeps blank lines across the slide pagination boundary", () => {
    const presentation = "x".repeat(798) + "\n\n\n\n" + "y".repeat(80);
    const slides = exportValue("pptx", messageId, presentation) as string[];
    expect(slides.join("")).toBe(presentation);
  });
});
