import { createHash } from "node:crypto";
import { z } from "zod";

const key = z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const epoch = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const manifestSchema = z.object({
  version:z.literal(1),
  snapshotId:key,
  ownerId:key,
  sourceSiteId:key,
  cutoffMs:epoch,
  postgresSha256:hash,
  blobsManifestSha256:hash,
}).strict();
const trustedAnchor = z.object({
  snapshotId:key,
  ownerId:key,
  sourceSiteId:key,
  manifestSha256:hash,
  targetSiteId:key,
  reconcileThroughMs:epoch,
}).strict();
const observation = z.object({
  targetSiteId:key,
  postgresSha256:hash,
  blobsManifestSha256:hash,
  durableJournal:z.object({
    coveredFromMs:epoch,
    coveredThroughMs:epoch,
    pendingEffectIds:z.array(key).max(2048),
  }).strict(),
}).strict();

/** Hash all fields using the validated version-1 canonical ordering. */
export function restoreManifestSha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(manifestSchema.parse(value))).digest("hex");
}

/** Pure review of results from an isolated restore. The trusted anchor and
 * measurements must come from authorized storage and an independent durable
 * journal, never the imported archive alone. No restore or unlock is executed. */
export function reviewIsolatedRestore(manifest: unknown, trusted: unknown, observed: unknown) {
  const m=manifestSchema.safeParse(manifest), a=trustedAnchor.safeParse(trusted), o=observation.safeParse(observed);
  const fail = (...gaps: string[]) => ({status:"BLOCKED" as const,gaps,dispatchEnabled:false as const});
  if (!m.success||!a.success||!o.success) return fail("INVALID_RESTORE_EVIDENCE");
  const snap=m.data, anchor=a.data, read=o.data;
  if (snap.ownerId!==anchor.ownerId||snap.snapshotId!==anchor.snapshotId||
    snap.sourceSiteId!==anchor.sourceSiteId||restoreManifestSha256(snap)!==anchor.manifestSha256) {
    return fail("SNAPSHOT_BINDING_MISMATCH");
  }
  if (read.targetSiteId!==anchor.targetSiteId||read.targetSiteId===snap.sourceSiteId) {
    return fail("TARGET_NOT_ISOLATED");
  }
  const gaps:string[]=[];
  if (read.postgresSha256!==snap.postgresSha256) gaps.push("POSTGRES_DIGEST_MISMATCH");
  if (read.blobsManifestSha256!==snap.blobsManifestSha256) gaps.push("BLOBS_DIGEST_MISMATCH");
  const journal=read.durableJournal;
  if (anchor.reconcileThroughMs<snap.cutoffMs||journal.coveredFromMs>snap.cutoffMs||
    journal.coveredThroughMs<anchor.reconcileThroughMs||journal.coveredFromMs>journal.coveredThroughMs) {
    gaps.push("JOURNAL_COVERAGE_UNVERIFIED");
  }
  if (journal.pendingEffectIds.length!==0) gaps.push("EFFECTS_UNRECONCILED");
  if (gaps.length) return fail(...gaps);
  return {status:"READY_FOR_HUMAN_REVIEW" as const,gaps:[],dispatchEnabled:false as const};
}
