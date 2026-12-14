import {describe, it, expect} from "vitest";
import {
  STEP_CONTEXT_BUDGET_BYTES,
  DIGEST_PASS_PAYLOAD_BYTES,
  DIGEST_TARGET_BYTES,
  utf8Bytes,
  sliceUtf8,
  fragmentLabel,
  planContextSegments,
  digestInstruction,
  digestPayloadBudget,
  compactKeyList,
  type SegmentPass,
} from "../../src/server/missions/context-segments.js";

function reassemble(passes: SegmentPass[], key: string, source: string): string {
  const fragments = passes.flatMap((p) => p.fragments).filter((f) => f.key === key)
    .sort((a, b) => a.offset - b.offset);
  let out = "";
  for (const f of fragments) out += sliceUtf8(source, f.offset, f.bytes).text;
  return out;
}

function payloadOf(pass: SegmentPass, sources: Map<string, string>): number {
  const entries = pass.fragments.map((f) => ({
    key: fragmentLabel(f.key, f.offset),
    text: sliceUtf8(sources.get(f.key)!, f.offset, f.bytes).text,
  }));
  return Buffer.byteLength(JSON.stringify(entries), "utf8");
}

describe("sliceUtf8", () => {
  it("slices ASCII by bytes and reports exact byte counts", () => {
    expect(sliceUtf8("hello world", 0, 5)).toEqual({text: "hello", bytes: 5});
    expect(sliceUtf8("hello world", 6, 5)).toEqual({text: "world", bytes: 5});
    expect(sliceUtf8("hello", 10, 5)).toEqual({text: "", bytes: 0});
  });
  it("never splits a multi-byte code point and tiles the source exactly", () => {
    const text = "aé🪽b—c"; // 1 + 2 + 4 + 1 + 3 + 1 = 12 bytes
    expect(utf8Bytes(text)).toBe(12);
    let offset = 0, out = "";
    while (offset < 12) {
      const s = sliceUtf8(text, offset, 4);
      expect(s.bytes).toBeGreaterThan(0);
      out += s.text; offset += s.bytes;
    }
    expect(out).toBe(text);
    // A code point larger than the window yields an empty slice (the segment
    // planner, not the slicer, owns the progress guarantee for that case).
    expect(sliceUtf8("🪽", 0, 3)).toEqual({text: "", bytes: 0});
  });
});

describe("planContextSegments", () => {
  it("keeps a small dependency set in one whole-fragment pass", () => {
    const deps = [{key: "work_a", text: "alpha"}, {key: "work_b", text: "beta"}];
    const passes = planContextSegments(deps, DIGEST_PASS_PAYLOAD_BYTES);
    expect(passes).toHaveLength(1);
    expect(passes[0]!.fragments).toEqual([
      {key: "work_a", offset: 0, bytes: 5},
      {key: "work_b", offset: 0, bytes: 4},
    ]);
  });
  it("segments a dependency set larger than the per-call budget instead of failing", () => {
    const big = "x".repeat(STEP_CONTEXT_BUDGET_BYTES + 5000);
    const deps = [{key: "work_big", text: big}, {key: "work_small", text: "tail"}];
    const sources = new Map(deps.map((d) => [d.key, d.text]));
    const passes = planContextSegments(deps, DIGEST_PASS_PAYLOAD_BYTES);
    expect(passes.length).toBeGreaterThan(1);
    for (const pass of passes) {
      expect(pass.fragments.length).toBeGreaterThan(0);
      expect(payloadOf(pass, sources)).toBeLessThanOrEqual(DIGEST_PASS_PAYLOAD_BYTES);
      expect(pass.payloadBytes).toBe(payloadOf(pass, sources));
    }
    // Byte-exact coverage: every dependency is reproduced by its fragments.
    expect(reassemble(passes, "work_big", big)).toBe(big);
    expect(reassemble(passes, "work_small", "tail")).toBe("tail");
  });
  it("tiles a single oversized dependency across passes with no gaps or overlaps", () => {
    const text = "0123456789".repeat(5000); // 50,000 bytes
    const passes = planContextSegments([{key: "work_huge", text}], 8000);
    const fragments = passes.flatMap((p) => p.fragments);
    let expected = 0;
    for (const f of fragments) {
      expect(f.offset).toBe(expected);
      expected += f.bytes;
    }
    expect(expected).toBe(50000);
    expect(reassemble(passes, "work_huge", text)).toBe(text);
  });
  it("keeps multi-byte text intact across fragment boundaries", () => {
    const text = "é".repeat(9000); // 18,000 bytes, every boundary is mid-stream
    const passes = planContextSegments([{key: "work_utf", text}], 8000);
    expect(passes.length).toBeGreaterThan(1);
    expect(reassemble(passes, "work_utf", text)).toBe(text);
  });
  it("packs several medium dependencies greedily without splitting when avoidable", () => {
    const deps = [0, 1, 2].map((i) => ({key: "work_" + i, text: "y".repeat(3000)}));
    const passes = planContextSegments(deps, DIGEST_PASS_PAYLOAD_BYTES);
    // 3 x ~3,050 serialized bytes: two fit in one 8,000 pass, third spills.
    expect(passes).toHaveLength(2);
    expect(passes[0]!.fragments.every((f) => f.offset === 0)).toBe(true);
  });
});

describe("serialized context budgets", () => {
  it("accounts for JSON escaping and preserves every source byte", () => {
    const source = (String.fromCharCode(34, 92, 10, 0) + "é🪽").repeat(4000);
    const passes = planContextSegments([{key:"escaped",text:source}], 8000);
    const sources = new Map([["escaped", source]]);
    for (const pass of passes) {
      expect(payloadOf(pass,sources)).toBe(pass.payloadBytes);
      expect(pass.payloadBytes).toBeLessThanOrEqual(8000);
    }
    expect(reassemble(passes,"escaped",source)).toBe(source);
  });
  it("caps fragments at the runtime schema limit", () => {
    const deps = Array.from({length:100},(_,i)=>({key:"k"+i,text:"x"}));
    const passes = planContextSegments(deps,8000);
    expect(passes.every(pass=>pass.fragments.length<=64)).toBe(true);
    expect(passes.flatMap(pass=>pass.fragments)).toHaveLength(100);
  });
});

describe("digest helpers", () => {
  it("labels continuation fragments distinctly from the whole dependency", () => {
    expect(fragmentLabel("work_a", 0)).toBe("work_a");
    expect(fragmentLabel("work_a", 4000)).toBe("work_a#4000");
  });
  it("produces a bounded digest instruction naming the target and the size target", () => {
    const instruction = digestInstruction("synthesize");
    expect(instruction).toContain("synthesize");
    expect(instruction).toContain(String(DIGEST_TARGET_BYTES));
    expect(utf8Bytes(instruction)).toBeLessThan(1200);
  });
  it("compacts a planning key list below the JSON form", () => {
    const keys = Array.from({length: 300}, (_, i) => "work_" + "k".repeat(40) + i);
    const compact = compactKeyList(keys);
    expect(compact.split(",")).toHaveLength(300);
    expect(utf8Bytes(compact)).toBeLessThan(utf8Bytes(JSON.stringify(keys)));
  });
});


describe("digest prompt overhead", () => {
  it("subtracts the actual multibyte prefix before packing serialized fragments", () => {
    const prefix = "á🪽".repeat(3000);
    const source = ('"\\\n🪽').repeat(1600);
    const sources = new Map([["work_a", source]]);
    const budget = digestPayloadBudget(prefix);
    expect(budget).toBe(2000);
    const passes = planContextSegments([{key:"work_a", text:source}], budget);
    expect(passes.length).toBeGreaterThan(1);
    for(const pass of passes) expect(utf8Bytes(prefix)+payloadOf(pass,sources)).toBeLessThanOrEqual(STEP_CONTEXT_BUDGET_BYTES);
    expect(reassemble(passes,"work_a",source)).toBe(source);
  });
  it("reports no available payload when fixed overhead exhausts the call", () => {
    expect(digestPayloadBudget("x".repeat(STEP_CONTEXT_BUDGET_BYTES))).toBe(0);
    expect(() => planContextSegments([{key:"work_a",text:"a"}], 0)).toThrow("CONTEXT_SEGMENT_BUDGET");
  });
});
