import { z } from "zod";
import { createSkillRegistry, type SkillRecord } from "./registry";

const idSchema = z.string().max(96).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const revisionSchema = z.string().regex(/^[a-f0-9]{40}$/);
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const evidenceSchema = z.object({
  skillId: idSchema,
  source: z.object({
    revision: revisionSchema,
    sha256: sha256Schema,
  }).strict(),
  license: z.object({
    identifier: z.string().max(80).regex(/^[A-Za-z0-9][A-Za-z0-9.+-]*$/),
    evidenceSha256: sha256Schema,
    decision: z.enum(["COMPATIBLE_READ_ONLY", "NOT_COMPATIBLE"]),
  }).strict().optional(),
  test: z.object({
    scenario: idSchema.optional(),
    aionRevision: revisionSchema,
    reportSha256: sha256Schema,
    result: z.enum(["PASS", "FAIL"]),
  }).strict().optional(),
}).strict();

type Gap =
  | "SOURCE_NOT_PINNED"
  | "EVIDENCE_MISSING"
  | "EVIDENCE_INVALID"
  | "SOURCE_MISMATCH"
  | "LICENSE_REVIEW_MISSING"
  | "LICENSE_INCOMPATIBLE"
  | "AION_TEST_MISSING"
  | "SCENARIO_MISMATCH"
  | "AION_TEST_STALE"
  | "AION_TEST_FAILED";

export type SkillEvidenceReview = Readonly<{
  status: "PENDING" | "READY_FOR_HUMAN_REVIEW";
  gaps: readonly Gap[];
  executionEnabled: false;
}>;

/**
 * Compare a review packet to immutable catalog metadata and the requested AION
 * revision. This does not authenticate a reviewer, verify report contents, or
 * grant permissions. READY means ready for a human to check the cited evidence.
 */
export function inspectSkillReview(
  record: SkillRecord,
  input: unknown,
  aionRevision: string,
  scenario?: string,
): SkillEvidenceReview {
  const pending = (...gaps: Gap[]): SkillEvidenceReview => Object.freeze({
    status: "PENDING",
    gaps: Object.freeze(gaps),
    executionEnabled: false,
  });
  if (!record.source) return pending("SOURCE_NOT_PINNED");
  if (input == null) return pending("EVIDENCE_MISSING");
  const parsed = evidenceSchema.safeParse(input);
  if (!parsed.success || !revisionSchema.safeParse(aionRevision).success) {
    return pending("EVIDENCE_INVALID");
  }
  const packet = parsed.data;
  if (packet.skillId !== record.id ||
      packet.source.revision !== record.source.revision ||
      packet.source.sha256 !== record.source.sha256) {
    return pending("SOURCE_MISMATCH");
  }
  const gaps: Gap[] = [];
  if (!packet.license) gaps.push("LICENSE_REVIEW_MISSING");
  else if (packet.license.decision === "NOT_COMPATIBLE") gaps.push("LICENSE_INCOMPATIBLE");

  if (!packet.test) gaps.push("AION_TEST_MISSING");
  else if (scenario && packet.test.scenario !== scenario) gaps.push("SCENARIO_MISMATCH");
  else if (packet.test.aionRevision !== aionRevision) gaps.push("AION_TEST_STALE");
  else if (packet.test.result === "FAIL") gaps.push("AION_TEST_FAILED");

  if (gaps.length > 0) return pending(...gaps);
  return Object.freeze({
    status: "READY_FOR_HUMAN_REVIEW",
    gaps: Object.freeze([]),
    executionEnabled: false,
  });
}

type SkillRegistry = Pick<ReturnType<typeof createSkillRegistry>, "get">;
const requestedIdsSchema = z.array(idSchema).max(12);

/** Explicit-ID lookup only. Unknown IDs are reported, never expanded or loaded. */
export function pickSkillMetadata(request: unknown, registry: SkillRegistry = createSkillRegistry()) {
  const ids = requestedIdsSchema.parse(request);
  const records: SkillRecord[] = [];
  const missingIds: string[] = [];
  for (const id of new Set(ids)) {
    const record = registry.get(id);
    if (record) records.push(record);
    else missingIds.push(id);
  }
  return Object.freeze({
    records: Object.freeze(records),
    missingIds: Object.freeze(missingIds),
  });
}
