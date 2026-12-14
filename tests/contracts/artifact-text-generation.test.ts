import { describe, expect, it } from "vitest";
import { codec } from "../../src/server/files/codec.js";
import { verifyArtifactBytes } from "../../src/server/artifacts/manifest.js";
import { generateCsvArtifact, generateJsonArtifact, generateChatJsonArtifact } from "../../src/server/artifacts/text-generation.js";

const id = { id: "test-output", taskRef: "test-task", name: "test-output.csv" };
const json = { ...id, name: "test-output.json" };

describe("native artifact generation", () => {
  it("quotes CSV cells and records exact UTF-8 bytes without treating numeric negatives as formulas", () => {
    const result = generateCsvArtifact({
      ...id, columns: ["Nome", "Valor"], rows: [['Café, "do dia"', -3.5], ["Uma\nnota", null]],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.artifact.content).toBe('Nome,Valor\r\n"Café, ""do dia""",-3.5\r\n"Uma\nnota",\r\n');
    expect(verifyArtifactBytes(result.artifact.entry, Buffer.from(result.artifact.content), "text/csv"))
      .toEqual({ verified: true, reasons: [] });
  });

  it("rejects text formulas rather than silently rewriting the export, and rejects inconsistent rows", () => {
    expect(generateCsvArtifact({ ...id, columns: ["=1"], rows: [] }))
      .toEqual({ ok: false, reasons: ["CSV_FORMULA_LIKE_TEXT"] });
    expect(generateCsvArtifact({ ...id, columns: ["Count"], rows: [["  =1"]] }))
      .toEqual({ ok: false, reasons: ["CSV_FORMULA_LIKE_TEXT"] });
    expect(generateCsvArtifact({ ...id, columns: ["Count"], rows: [[]] }))
      .toEqual({ ok: false, reasons: ["ROW_WIDTH_MISMATCH"] });
  });

  it("rejects output at the byte ceiling without returning a partial artifact", () => {
    const repeated = "é".repeat(16_384);
    const rows = Array.from({ length: 900 }, () => [repeated]);
    expect(generateCsvArtifact({ ...id, columns: ["Notes"], rows }))
      .toEqual({ ok: false, reasons: ["OUTPUT_SIZE_EXCEEDED"] });
    expect(generateJsonArtifact({ ...json, value: rows.map(([text]) => text) }))
      .toEqual({ ok: false, reasons: ["OUTPUT_SIZE_EXCEEDED"] });
  });

  it("canonicalizes JSON object keys while retaining array order and exact bytes", () => {
    const first = generateJsonArtifact({ ...json, value: { z: [1, null], a: { y: 4, x: "ação" } } });
    const second = generateJsonArtifact({ ...json, value: { a: { x: "ação", y: 4 }, z: [1, null] } });
    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.artifact.content).toBe('{"a":{"x":"ação","y":4},"z":[1,null]}\n');
    expect(verifyArtifactBytes(first.artifact.entry, Buffer.from(first.artifact.content), "application/json").verified)
      .toBe(true);
  });

  it("does not omit values or invoke custom conversions", () => {
    let calls = 0;
    const accessor = { get title() { calls++; return "ignored"; } };
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const value of [{ hidden: undefined }, [NaN], Array(3), new Date(0), accessor, cycle]) {
      expect(generateJsonArtifact({ ...json, value })).toEqual({ ok: false, reasons: ["JSON_INVALID"] });
    }
    expect(calls).toBe(0);
    let deep: unknown = 1;
    for (let i = 0; i < 35; i++) deep = [deep];
    expect(generateJsonArtifact({ ...json, value: deep })).toEqual({ ok: false, reasons: ["JSON_DEPTH_EXCEEDED"] });
  });

  it("withholds output when the manifest disallows the artifact metadata", () => {
    expect(generateJsonArtifact({ ...id, value: { ok: true } }))
      .toEqual({ ok: false, reasons: ["MANIFEST_REJECTED"] });
  });
});

describe("bounded JSON chat export", () => {
  it("round-trips long Unicode and escape sequences without relaxing the generic cap", async () => {
    const value = { messageId: "test-message", text: ('ação 🦉 "linha"\\\n').repeat(2400) };
    expect(value.text.length).toBeGreaterThan(32_768);
    expect(generateJsonArtifact({...json,value})).toEqual({ok:false,reasons:["JSON_STRING_EXCEEDED"]});
    const result = generateChatJsonArtifact({...json,...value});
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const observation=await codec("json",{bytes:Buffer.from(result.artifact.content)});
    expect(JSON.parse(observation.text)).toEqual(value);
    expect(verifyArtifactBytes(result.artifact.entry,Buffer.from(result.artifact.content),"application/json").verified).toBe(true);
  });
  it("preserves short export bytes and refuses both source and escape-expanded overflow", () => {
    const value = {messageId:"test-message",text:"short"};
    expect(generateChatJsonArtifact({...json,...value})).toEqual(generateJsonArtifact({...json,value}));
    for(const text of ["x".repeat(450_001), String.fromCharCode(1).repeat(90_000)])
      expect(generateChatJsonArtifact({...json,messageId:value.messageId,text}))
        .toEqual({ok:false,reasons:["CHAT_EXPORT_LIMIT"]});
  });
});
