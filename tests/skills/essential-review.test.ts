import { expect, it } from "vitest";
import { essentialReviewQueue } from "../../src/server/skills/essential-review";
import { createSkillRegistry } from "../../src/server/skills/registry";

const revision = "1".repeat(40);
it.each(createSkillRegistry().list().filter(r => r.essential))("requires all review cases for $id", record => {
  const evidence = new Map<string, unknown>();
  const current = () => essentialReviewQueue(revision, evidence).find(r => r.id === record.id)!;
  const { checks } = current();
  expect(checks).toHaveLength(3);
  for (const {scenario} of checks) {
    expect(current().readyForReview).toBe(false);
    evidence.set(record.id + "/" + scenario, {
      skillId: record.id, source: { revision: record.source!.revision, sha256: record.source!.sha256 },
      license: { identifier: "TEST", evidenceSha256: "2".repeat(64), decision: "COMPATIBLE_READ_ONLY" },
      test: { scenario, aionRevision: revision, reportSha256: "3".repeat(64), result: "PASS" },
    });
  }
  expect(current()).toMatchObject({ readyForReview: true, executionEnabled: false });
  const first = record.id + "/" + checks[0]!.scenario;
  evidence.set(first, evidence.get(record.id + "/" + checks[1]!.scenario));
  expect(current().checks[0]!.review.gaps).toContain("SCENARIO_MISMATCH");
  expect(current().readyForReview).toBe(false);
  expect(essentialReviewQueue("4".repeat(40), evidence).every(r => !r.readyForReview)).toBe(true);
});
