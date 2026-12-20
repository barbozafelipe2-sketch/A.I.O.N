import type { AuthPool } from "../auth/identity.js";
import { composeHostedCapturePorts } from "./backup-capture.js";
import { netlifyManifestStore, type BlobsManifestStore } from "./backup-manifest-store.js";
import {
  applyRetention,
  backupSnapshotDue,
  DEFAULT_RETENTION_POLICY,
  type RetentionOutcome,
  type RetentionPolicy,
} from "./backup-retention.js";
import { createBackupService, type BackupOutcome } from "./backup-service.js";

/**
 * Backup automation pass (Fase 09): one throttled snapshot through the
 * EXISTING maintenance sweep — no second scheduler is created anywhere.
 * The pass is inert unless the caller enables it (the sweep lane binds
 * `AION_BACKUP_SNAPSHOT_ENABLED=1`; default OFF):
 *
 * 1. If the latest stored manifest is younger than the minimum interval
 *    (default 24h), the pass is a no-op (`NOT_DUE`).
 * 2. Otherwise the backup service captures the three stores and stores
 *    the manifest only when it has zero problems.
 * 3. Only after a clean snapshot is stored, evaluate retention over the
 *    catalog. Physical purge additionally requires
 *    `purgeEnabled` (bound by callers to
 *    `AION_BACKUP_RETENTION_PURGE_ENABLED=1`, default OFF).
 */

export const DEFAULT_SNAPSHOT_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface BackupAutomationDeps {
  service: ReturnType<typeof createBackupService>;
  catalog: BlobsManifestStore;
}

export interface BackupAutomationOutcome {
  ran: boolean;
  reason?: "NOT_DUE";
  snapshotId?: string;
  backup?: BackupOutcome;
  retention?: RetentionOutcome;
}

export function snapshotIdFor(nowMs: number): string {
  return "snap-" + new Date(nowMs).toISOString().replace(/[:.]/g, "-");
}

export async function runBackupAutomation(
  deps: BackupAutomationDeps,
  opts: {
    nowMs: number;
    minIntervalMs?: number;
    purgeEnabled?: boolean;
    policy?: RetentionPolicy;
  },
): Promise<BackupAutomationOutcome> {
  const minIntervalMs = opts.minIntervalMs ?? DEFAULT_SNAPSHOT_MIN_INTERVAL_MS;
  const latest = await deps.catalog.latest();
  if (!backupSnapshotDue(latest?.createdAt ?? null, opts.nowMs, minIntervalMs)) {
    return { ran: false, reason: "NOT_DUE" };
  }
  // A prior invocation may have completed the manifest but lost the CAS.
  // Repair before re-capturing, and do not run retention on partial recovery.
  const recovered=await deps.catalog.repairLatest();
  if(!backupSnapshotDue(recovered?.createdAt??null,opts.nowMs,minIntervalMs))
    return {ran:false,reason:"NOT_DUE"};
  const snapshotId = snapshotIdFor(opts.nowMs);
  const backup = await deps.service.runBackup(snapshotId, opts.nowMs);
  // Keep all prior manifests when the new capture failed or could not be stored.
  if (!backup.stored || backup.problems.length > 0) return { ran: true, snapshotId, backup };
  const retention = await applyRetention(deps.catalog, opts.policy ?? DEFAULT_RETENTION_POLICY, {
    purgeEnabled: opts.purgeEnabled === true,
    nowMs: opts.nowMs,
  });
  return { ran: true, snapshotId, backup, retention };
}

/** Hosted composition shared by the sweep lane and the owner endpoint. */
export function composeHostedBackup(pool: AuthPool): BackupAutomationDeps {
  const catalog = netlifyManifestStore();
  return { catalog, service: createBackupService(composeHostedCapturePorts(pool), catalog) };
}
