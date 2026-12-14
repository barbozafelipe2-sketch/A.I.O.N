import { describe, expect, it, vi } from "vitest";
import { createSkillRegistry } from "../../src/server/skills/registry";
import { inspectSkillReview, pickSkillMetadata } from "../../src/server/skills/review-evidence";

const registry = createSkillRegistry();
const vigia = registry.get("vigia")!;
const revision = "b".repeat(40);
const packet = {
  skillId: vigia.id,
  source: { revision: vigia.source!.revision, sha256: vigia.source!.sha256 },
  license: {
    identifier: "MIT",
    evidenceSha256: "c".repeat(64),
    decision: "COMPATIBLE_READ_ONLY",
  },
  test: { aionRevision: revision, reportSha256: "d".repeat(64), result: "PASS" },
};

describe("review of AION skill metadata", () => {
  it("does not treat Olympus TESTED as local evidence", () => {
    const fromOlympus = registry.get("wide-research")!;
    expect(fromOlympus.originStatus).toBe("DOCUMENTED");
    const tested = registry.get("archify")!;
    expect(tested.originStatus).toBe("TESTED");
    expect(inspectSkillReview(tested, packet, revision).gaps).toEqual(["SOURCE_MISMATCH"]);
    expect(inspectSkillReview({ ...tested, source: null }, packet, revision).gaps).toEqual(["SOURCE_NOT_PINNED"]);
    expect(inspectSkillReview(vigia, undefined, revision).gaps).toEqual(["EVIDENCE_MISSING"]);
  });

  it("binds evidence to the exact skill, source revision and bytes", () => {
    expect(inspectSkillReview(vigia, { ...packet, skillId: "ancora" }, revision).gaps).toEqual(["SOURCE_MISMATCH"]);
    expect(inspectSkillReview(vigia, {
      ...packet, source: { ...packet.source, sha256: "e".repeat(64) },
    }, revision).gaps).toEqual(["SOURCE_MISMATCH"]);
    expect(inspectSkillReview(vigia, {
      ...packet, source: { ...packet.source, revision: "f".repeat(40) },
    }, revision).gaps).toEqual(["SOURCE_MISMATCH"]);
  });

  it("distinguishes missing license, incompatible license and stale/failed testing", () => {
    expect(inspectSkillReview(vigia, { ...packet, license: undefined, test: undefined }, revision).gaps)
      .toEqual(["LICENSE_REVIEW_MISSING", "AION_TEST_MISSING"]);
    expect(inspectSkillReview(vigia, {
      ...packet, license: { ...packet.license, decision: "NOT_COMPATIBLE" },
    }, "a".repeat(40)).gaps).toEqual(["LICENSE_INCOMPATIBLE", "AION_TEST_STALE"]);
    expect(inspectSkillReview(vigia, {
      ...packet, test: { ...packet.test, result: "FAIL" },
    }, revision).gaps).toEqual(["AION_TEST_FAILED"]);
  });

  it("a complete packet is reviewable but cannot authorize execution", () => {
    expect(inspectSkillReview(vigia, packet, revision)).toEqual({
      status: "READY_FOR_HUMAN_REVIEW", gaps: [], executionEnabled: false,
    });
    expect(vigia.homologation).toBe("PENDING");
    expect(vigia.grantedPermissions).toEqual([]);
    expect(inspectSkillReview(vigia, { ...packet, executionEnabled: true }, revision).gaps)
      .toEqual(["EVIDENCE_INVALID"]);
    expect(inspectSkillReview(vigia, packet, "main").gaps).toEqual(["EVIDENCE_INVALID"]);
  });
});

describe("selective skill metadata lookup", () => {
  it("only looks up unique explicitly requested IDs and reports exact misses", () => {
    const get = vi.fn(registry.get);
    const result = pickSkillMetadata(["vigia", "not-found", "ancora", "vigia"], { get });
    expect(get.mock.calls).toEqual([["vigia"], ["not-found"], ["ancora"]]);
    expect(result.records.map(({ id }) => id)).toEqual(["vigia", "ancora"]);
    expect(result.missingIds).toEqual(["not-found"]);
    expect(result.records.every(({ executionEnabled }) => !executionEnabled)).toBe(true);
  });

  it("rejects oversized or invalid lists before making any lookup", () => {
    const get = vi.fn(registry.get);
    expect(() => pickSkillMetadata(Array(13).fill("vigia"), { get })).toThrow();
    expect(() => pickSkillMetadata(["vigia", "invalid path"], { get })).toThrow();
    expect(get).not.toHaveBeenCalled();
    expect(pickSkillMetadata([], { get })).toEqual({ records: [], missingIds: [] });
  });
});
