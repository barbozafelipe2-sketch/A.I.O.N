import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MAX_ARTIFACT_SIZE_BYTES,
  MAX_ARTIFACT_MANIFEST_ENTRIES,
  verifyArtifactBytes,
  projectArtifactManifest,
} from "../../src/server/artifacts/manifest.js";

// Phase 07 artifact manifest contract. Fixtures are fictional metadata only:
// no artifact is generated, read, stored or delivered by this contract.
const HASH_A = "c".repeat(64);
const HASH_B = "d".repeat(64);

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "fixture-report",
    name: "fixture-report.pdf",
    kind: "pdf",
    mime: "application/pdf",
    sizeBytes: 2048,
    sha256: HASH_A,
    taskRef: "task-fixture-1",
    ...overrides,
  };
}

describe("Phase 07 artifact manifest", () => {
  it("accepts an empty manifest and rejects malformed envelopes", () => {
    expect(projectArtifactManifest({ manifestVersion: 1, artifacts: [] })).toEqual({
      entries: [],
      rejected: [],
      conflicts: [],
      deliverables: [],
    });
    expect(projectArtifactManifest(undefined).entries).toEqual([]);
    expect(projectArtifactManifest({ manifestVersion: 2, artifacts: [] }).entries).toEqual([]);
    expect(projectArtifactManifest({ manifestVersion: 1 }).entries).toEqual([]);
  });

  it("projects a complete, consistent entry as deliverable", () => {
    const result = projectArtifactManifest({ manifestVersion: 1, artifacts: [entry()] });
    expect(result.deliverables).toEqual([
      {
        id: "fixture-report",
        name: "fixture-report.pdf",
        kind: "pdf",
        mime: "application/pdf",
        sizeBytes: 2048,
        sha256: HASH_A,
      },
    ]);
  });

  it("rejects a declared MIME type that is not the real type for the kind", () => {
    const result = projectArtifactManifest({
      manifestVersion: 1,
      artifacts: [
        entry({ mime: "text/html" }),
        entry({ id: "fixture-sheet", name: "sheet.xlsx", kind: "xlsx", mime: "application/pdf" }),
      ],
    });
    expect(result.entries).toEqual([]);
    expect(result.rejected.map((r) => r.reasons)).toEqual([["MIME_MISMATCH"], ["MIME_MISMATCH"]]);
  });

  it("rejects names that escape a directory or disagree with the kind extension", () => {
    const result = projectArtifactManifest({
      manifestVersion: 1,
      artifacts: [
        entry({ name: "../escape.pdf" }),
        entry({ name: "nested/report.pdf" }),
        entry({ name: "report.docx" }),
        entry({ name: ".hidden.pdf" }),
      ],
    });
    expect(result.entries).toEqual([]);
    expect(result.rejected.map((r) => r.reasons)).toEqual([
      ["NAME_EXTENSION_MISMATCH"],
      ["NAME_EXTENSION_MISMATCH"],
      ["NAME_EXTENSION_MISMATCH"],
      ["NAME_EXTENSION_MISMATCH"],
    ]);
  });

  it("rejects missing hashes and sizes outside the safety bound", () => {
    const result = projectArtifactManifest({
      manifestVersion: 1,
      artifacts: [
        entry({ sha256: "xyz" }),
        entry({ sizeBytes: 0 }),
        entry({ sizeBytes: MAX_ARTIFACT_SIZE_BYTES + 1 }),
        entry({ sizeBytes: 1.5 }),
      ],
    });
    expect(result.entries).toEqual([]);
    expect(result.rejected.map((r) => r.reasons)).toEqual([
      ["SHA256_INVALID"],
      ["SIZE_INVALID"],
      ["SIZE_INVALID"],
      ["SIZE_INVALID"],
    ]);
  });

  it("flags the same artifact id with different hashes as a conflict and withholds delivery", () => {
    const result = projectArtifactManifest({
      manifestVersion: 1,
      artifacts: [
        entry({ sha256: HASH_A }),
        entry({ sha256: HASH_B }),
        entry({ id: "fixture-data", name: "data.csv", kind: "csv", mime: "text/csv" }),
      ],
    });
    expect(result.conflicts).toEqual([{ id: "fixture-report", hashes: [HASH_A, HASH_B] }]);
    expect(result.deliverables.map((d) => d.id)).toEqual(["fixture-data"]);
  });

  it("collapses exact duplicates and orders deliverables deterministically by id", () => {
    const result = projectArtifactManifest({
      manifestVersion: 1,
      artifacts: [
        entry({ id: "zeta-artifact", name: "z.json", kind: "json", mime: "application/json" }),
        entry({ id: "alpha-artifact", name: "a.json", kind: "json", mime: "application/json" }),
        entry({ id: "zeta-artifact", name: "z.json", kind: "json", mime: "application/json" }),
      ],
    });
    expect(result.deliverables.map((d) => d.id)).toEqual(["alpha-artifact", "zeta-artifact"]);
  });
});


describe("artifact manifest integrity boundaries", () => {
  it("rejects an oversized entire manifest instead of projecting a partial prefix", () => {
    const rows = Array.from({ length: MAX_ARTIFACT_MANIFEST_ENTRIES }, (_, i) => entry({ id: `test-${i}` }));
    expect(projectArtifactManifest({ manifestVersion: 1, artifacts: rows }).deliverables).toHaveLength(rows.length);
    const oversized = projectArtifactManifest({ manifestVersion: 1, artifacts: [...rows, rows[0]] });
    expect(oversized).toEqual({
      entries: [], rejected: [], conflicts: [], deliverables: [], manifestError: "MANIFEST_LIMIT_EXCEEDED",
    });
    expect(projectArtifactManifest({ manifestVersion: 2 }).manifestError).toBe("MANIFEST_INVALID");
  });

  it("does not collapse different task bindings or metadata under the same artifact ID and hash", () => {
    const projection = projectArtifactManifest({
      manifestVersion: 1, artifacts: [entry(), entry({ taskRef: "other-fixture-task" }), entry({ name: "alternate.pdf" })],
    });
    expect(projection.entries).toHaveLength(3);
    expect(projection.conflicts).toEqual([{ id: "fixture-report", hashes: [HASH_A] }]);
    expect(projection.deliverables).toEqual([]);
  });

  it("verifies actual size, separately observed MIME and content hash", () => {
    const bytes = Buffer.from('{"fixture":42}');
    const expected = entry({
      kind: "json", name: "sample.json", mime: "application/json", sizeBytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(verifyArtifactBytes(expected, bytes, "application/json")).toEqual({ verified: true, reasons: [] });
    expect(verifyArtifactBytes(expected, bytes, "text/plain").reasons).toEqual(["OBSERVED_MIME_MISMATCH"]);
    expect(verifyArtifactBytes(expected, bytes.subarray(1), "application/json").reasons).toEqual(["BYTE_SIZE_MISMATCH"]);
    expect(verifyArtifactBytes(expected, Buffer.from('{"fixture":43}'), "application/json").reasons)
      .toEqual(["CONTENT_HASH_MISMATCH"]);
  });
});
