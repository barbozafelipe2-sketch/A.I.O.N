import { createHash } from "node:crypto";
import {
  buildBackupManifest,
  planRestore,
  type BackupEntry,
  type BackupManifest,
  type BackupStore,
  type PostgresTableInventory,
  type ManifestProblem,
  type RestorePlan,
} from "./backup-manifest.js";

/**
 * Backup automation service (Fase 09, ponto 8: "automatizar backup e
 * restauração do banco, dos arquivos e do diário de execução").
 *
 * The service is the executable half of `backup-manifest.ts`: capture
 * ports read the three real stores (PostgreSQL, the private objects
 * Blobs store and the independent operation journal), the manifest is
 * built and validated by the contract, and only a manifest with zero
 * problems is stored as a usable snapshot. A manifest with problems is
 * returned to the caller and NEVER persisted as a snapshot — a broken
 * backup must not look like a good one.
 *
 * Restore stays gated: `verifyAndPlan` re-captures the live stores,
 * marks a store verified only when its fresh digest equals the manifest
 * digest, and delegates the decision to `planRestore`. Executing the
 * restore itself is not done here — it needs an isolated target and the
 * owner's explicit authorization (see restore-review.ts).
 */

export interface CapturePort {
  capture(): Promise<{ ref: string; hash: string; bytes: number; tables?:PostgresTableInventory[] }>;
}

export interface BackupPorts {
  postgres: CapturePort;
  blobs: CapturePort;
  journal: CapturePort;
}

export interface ManifestStore {
  put(snapshotId: string, manifest: BackupManifest): Promise<void>;
  get(snapshotId: string): Promise<BackupManifest | null>;
  latest(): Promise<BackupManifest | null>;
}

export interface BackupOutcome {
  manifest: BackupManifest;
  problems: ManifestProblem[];
  stored: boolean;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Canonical digest over a blob store listing: sorted [key, size, etag]. */
export function digestBlobListing(blobs: readonly { key: string; size?: number; etag?: string }[]): {
  hash: string;
  bytes: number;
} {
  const rows = blobs
    .map((b) => [b.key, b.size ?? 0, b.etag ?? ""] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    hash: sha256(JSON.stringify(rows)),
    bytes: rows.reduce((sum, row) => sum + (Number.isInteger(row[1]) && row[1] > 0 ? row[1] : 0), 0),
  };
}

/** Canonical digest over per-table Postgres facts: sorted [table, sizeBytes, rowCount]. */
export function digestPostgresTables(
  tables: readonly { table: string; sizeBytes: number; rowCount: number }[],
): { hash: string; bytes: number } {
  const rows = tables
    .map((t) => [t.table, t.sizeBytes, t.rowCount] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    hash: sha256(JSON.stringify(rows)),
    bytes: rows.reduce((sum, row) => sum + (Number.isInteger(row[1]) && row[1] > 0 ? row[1] : 0), 0),
  };
}

export function createBackupService(ports: BackupPorts, store: ManifestStore) {
  async function captureAll(nowMs: number): Promise<BackupEntry[]> {
    const capturedAt = nowMs;
    const [postgres, blobs, journal] = await Promise.all([
      ports.postgres.capture(),
      ports.blobs.capture(),
      ports.journal.capture(),
    ]);
    const entry = (store: BackupStore, c: Awaited<ReturnType<CapturePort["capture"]>>): BackupEntry => ({
      store,
      ref: c.ref,
      hash: c.hash,
      bytes: c.bytes,
      capturedAt,
      ...(c.tables===undefined?{}:{tables:c.tables}),
    });
    return [entry("POSTGRES", postgres), entry("BLOBS", blobs), entry("JOURNAL", journal)];
  }

  return {
    /** Capture all stores, build the manifest and persist it only when sound. */
    async runBackup(snapshotId: string, nowMs: number): Promise<BackupOutcome> {
      const entries = await captureAll(nowMs);
      const { manifest, problems } = buildBackupManifest(snapshotId, nowMs, entries);
      if (problems.length > 0) return { manifest, problems, stored: false };
      await store.put(snapshotId, manifest);
      return { manifest, problems, stored: true };
    },

    /**
     * Re-capture the live stores and plan a restore of `snapshotId`.
     * A store counts as verified only when the fresh capture digest
     * matches the entire store inventory: ref, digest and measured size.
     */
    async verifyAndPlan(
      snapshotId: string,
      journalTailCount: number,
      nowMs: number,
    ): Promise<{ manifest: BackupManifest; plan: RestorePlan } | null> {
      const manifest = await store.get(snapshotId);
      if (!manifest) return null;
      const fresh = await captureAll(nowMs);
      const verifiedStores: BackupStore[] = [];
      for (const storeName of ["POSTGRES", "BLOBS", "JOURNAL"] as const) {
        const recordedEntries = manifest.entries.filter((e) => e.store === storeName);
        const recorded = recordedEntries[0];
        const current = fresh.find((e) => e.store === storeName);
        if (recordedEntries.length === 1 && recorded && current &&
          recorded.ref === current.ref && recorded.hash === current.hash && recorded.bytes === current.bytes) {
          verifiedStores.push(storeName);
        }
      }
      return { manifest, plan: planRestore(manifest, journalTailCount, verifiedStores) };
    },

    latest(): Promise<BackupManifest | null> {
      return store.latest();
    },
  };
}
