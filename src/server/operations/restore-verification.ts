import {
  planRestore,
  reconcileRestored,
  type BackupManifest,
  type BackupStore,
  type ReconciliationReport,
  type RestorePlan,
} from "./backup-manifest.js";
import type { BackupPorts } from "./backup-service.js";

/**
 * Full-restore verification harness (Fase 09, AION-005/AION-006). This is
 * the executable code that proves a snapshot against an ISOLATED target:
 * it re-captures the target's three stores through the same ports the
 * backup used, reconciles them entry-by-entry against the manifest
 * (`reconcileRestored`) and derives the gated restore plan
 * (`planRestore`). A target store counts as verified only when every
 * expected entry is observed with the same hash and size and nothing
 * extra appeared; the verification is `sound` only when the plan is
 * ready AND the reconciliation is clean.
 *
 * The harness performs no restore and unlocks nothing: executing a
 * hosted drill with it (real Postgres, Blobs and journal in an isolated
 * environment) is homologation — blocos 4/5 e 5/5 do plano de conclusão.
 * It is composed here so that drill, when authorized, runs exactly this
 * code instead of an ad-hoc script.
 */

export interface RestoreVerificationReport {
  snapshotId: string;
  plan: RestorePlan;
  reconciliation: ReconciliationReport;
  verifiedStores: BackupStore[];
  /** True only when the plan is ready and the target matches the manifest exactly. */
  sound: boolean;
}

export async function runRestoreVerification(
  manifest: BackupManifest,
  target: BackupPorts,
  journalTailCount: number,
  nowMs: number,
): Promise<RestoreVerificationReport> {
  const capturedAt = nowMs;
  const [postgres, blobs, journal] = await Promise.all([
    target.postgres.capture(),
    target.blobs.capture(),
    target.journal.capture(),
  ]);
  const observed = [
    { store: "POSTGRES" as const, ...postgres, capturedAt },
    { store: "BLOBS" as const, ...blobs, capturedAt },
    { store: "JOURNAL" as const, ...journal, capturedAt },
  ];
  const reconciliation = reconcileRestored(manifest.entries, observed);
  const verifiedStores = reconciliation.stores.filter((s) => s.verified).map((s) => s.store);
  const plan = planRestore(manifest, journalTailCount, verifiedStores);
  return {
    snapshotId: manifest.snapshotId,
    plan,
    reconciliation,
    verifiedStores,
    sound: plan.ready && reconciliation.clean,
  };
}
