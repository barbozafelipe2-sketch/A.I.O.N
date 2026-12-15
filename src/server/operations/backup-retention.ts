import type { SnapshotCatalog } from "./backup-manifest-store.js";

/**
 * Backup retention (Fase 09). The policy is a pure function with
 * conservative defaults; the executor is dry-run by construction —
 * physical purge only happens when the caller passes
 * `purgeEnabled: true`, which the sweep and the endpoint bind to a
 * dedicated env flag that defaults OFF. Deleting a backup is
 * destructive: nothing in this module is reachable without that flag,
 * and the policy itself can never purge the newest snapshot, the
 * newest `minKeep` snapshots, or anything younger than `keepWithinMs`,
 * however the inputs are arranged.
 */

export interface RetentionPolicy {
  /** Always keep at least this many newest snapshots. */
  keepNewest: number;
  /** Never purge a snapshot younger than this (ms). */
  keepWithinMs: number;
  /** Hard floor: retention never leaves fewer than this many snapshots. */
  minKeep: number;
}

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  keepNewest: 7,
  keepWithinMs: 30 * 24 * 60 * 60 * 1000,
  minKeep: 3,
};

export interface RetentionPlan {
  keep: string[];
  purge: string[];
}

export function planRetention(
  snapshots: readonly { snapshotId: string; createdAt: number }[],
  policy: RetentionPolicy,
  nowMs: number,
): RetentionPlan {
  // Do not propose any destructive plan from malformed policy/catalog data.
  const nonnegativeInteger = (value: number) => Number.isSafeInteger(value) && value >= 0;
  if (![policy.keepNewest, policy.minKeep, policy.keepWithinMs, nowMs].every(nonnegativeInteger) ||
      snapshots.some((snapshot) => !snapshot.snapshotId || !nonnegativeInteger(snapshot.createdAt)) ||
      new Set(snapshots.map((snapshot) => snapshot.snapshotId)).size !== snapshots.length) {
    throw Error("BACKUP_RETENTION_INVALID_INPUT");
  }
  const ordered = [...snapshots].sort(
    (a, b) => b.createdAt - a.createdAt || (a.snapshotId < b.snapshotId ? 1 : -1),
  );
  const keepFloor = Math.max(policy.keepNewest, policy.minKeep);
  const keep = new Set<string>();
  ordered.forEach((snap, index) => {
    if (index < keepFloor) keep.add(snap.snapshotId);
    if (nowMs - snap.createdAt < policy.keepWithinMs) keep.add(snap.snapshotId);
  });
  // The single newest snapshot is untouchable even under a degenerate policy.
  if (ordered[0]) keep.add(ordered[0].snapshotId);
  return {
    keep: ordered.filter((s) => keep.has(s.snapshotId)).map((s) => s.snapshotId),
    purge: ordered.filter((s) => !keep.has(s.snapshotId)).map((s) => s.snapshotId),
  };
}

export interface RetentionOutcome {
  plan: RetentionPlan;
  purged: string[];
  /** True when purge was not enabled: `plan.purge` is a proposal only. */
  dryRun: boolean;
}

export async function applyRetention(
  catalog: SnapshotCatalog,
  policy: RetentionPolicy,
  opts: { purgeEnabled: boolean; nowMs: number },
): Promise<RetentionOutcome> {
  const plan = planRetention(await catalog.listSnapshots(), policy, opts.nowMs);
  if (!opts.purgeEnabled) return { plan, purged: [], dryRun: true };
  const purged: string[] = [];
  for (const snapshotId of plan.purge) {
    await catalog.remove(snapshotId);
    purged.push(snapshotId);
  }
  return { plan, purged, dryRun: false };
}

/** Scheduling throttle for the sweep lane: a snapshot is due when none
 * exists yet or the latest is at least `minIntervalMs` old. */
export function backupSnapshotDue(latestCreatedAt: number | null, nowMs: number, minIntervalMs: number): boolean {
  return latestCreatedAt === null || nowMs - latestCreatedAt >= minIntervalMs;
}
