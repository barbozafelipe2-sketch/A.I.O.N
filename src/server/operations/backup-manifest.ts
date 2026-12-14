import { createHash } from "node:crypto";

/**
 * Backup manifest and restore plan (Blueprint 1.0, cap. 20.1 FASE 09 +
 * docs/roadmap-phase-gaps.md, Fase 09: "Backup/restauração Banco e Blobs
 * com diário, reconciliação e zero duplicação").
 *
 * This module is the pure contract around a backup: which stores were
 * captured (PostgreSQL, Blobs, the independent journal), with which
 * content hashes, and the ordered, gated plan that restores them into an
 * ISOLATED environment, replays journal entries written after the
 * snapshot, reconciles external effects BEFORE dispatches reopen, and
 * blocks selectively — never silently — whatever cannot be verified.
 *
 * It performs no backup and no restore by itself: `backup-service.ts`
 * captures the real stores through this contract and stores the manifest;
 * executing a restore against real stores still needs the hosted
 * environment, provider capability proof (PITR is a candidate, never
 * presumed — cap. 20.6.4) and the owner's authorization. What this
 * contract guarantees is that an incomplete, duplicated or tampered
 * manifest cannot produce a "ready" plan.
 */

export type BackupStore = "POSTGRES" | "BLOBS" | "JOURNAL";

export interface BackupEntry {
  store: BackupStore;
  /** Store-local reference (table set, blob prefix, journal segment). No secrets, no signed URLs. */
  ref: string;
  /** SHA-256 hex of the captured content. */
  hash: string;
  bytes: number;
  capturedAt: number;
}

export interface BackupManifest {
  snapshotId: string;
  createdAt: number;
  entries: BackupEntry[];
  totalBytes: number;
  /** SHA-256 over the canonical entry list; detects manifest tampering. */
  manifestHash: string;
}

export type ManifestProblem =
  | { type: "INVALID_HASH"; store: BackupStore; ref: string }
  | { type: "INVALID_SIZE"; store: BackupStore; ref: string }
  | { type: "DUPLICATE_REF"; store: BackupStore; ref: string }
  | { type: "CONFLICTING_HASH"; store: BackupStore; ref: string }
  | { type: "MISSING_STORE"; store: BackupStore }
  | { type: "MANIFEST_HASH_MISMATCH" };

const SHA256_HEX = /^[0-9a-f]{64}$/;
const REQUIRED_STORES: BackupStore[] = ["POSTGRES", "BLOBS", "JOURNAL"];

function canonicalEntries(entries: readonly BackupEntry[]): string {
  // Total order over the full entry tuple: the canonical form must be a
  // function of the entry SET, never of input order. The previous
  // comparator never returned 0 and ignored hash/bytes/capturedAt, so two
  // manifests with the same entries in different orders could hash
  // differently when a store:ref was duplicated (audit 2026-12-13, A-02).
  const sorted = [...entries].sort((a, b) => {
    const ka = [a.store, a.ref, a.hash, String(a.bytes), String(a.capturedAt)];
    const kb = [b.store, b.ref, b.hash, String(b.bytes), String(b.capturedAt)];
    for (let i = 0; i < ka.length; i += 1) {
      const a = ka[i] ?? "";
      const b = kb[i] ?? "";
      if (a < b) return -1;
      if (a > b) return 1;
    }
    return 0;
  });
  return JSON.stringify(sorted.map((e) => [e.store, e.ref, e.hash, e.bytes, e.capturedAt]));
}

export function manifestHash(entries: readonly BackupEntry[]): string {
  return createHash("sha256").update(canonicalEntries(entries)).digest("hex");
}

/** Validate a manifest's entries; an empty problem list means structurally sound. */
export function validateManifest(entries: readonly BackupEntry[]): ManifestProblem[] {
  const problems: ManifestProblem[] = [];
  const seen = new Map<string, string>();
  for (const entry of entries) {
    if (!SHA256_HEX.test(entry.hash)) {
      problems.push({ type: "INVALID_HASH", store: entry.store, ref: entry.ref });
    }
    if (!(entry.bytes >= 0) || !Number.isInteger(entry.bytes)) {
      problems.push({ type: "INVALID_SIZE", store: entry.store, ref: entry.ref });
    }
    const key = `${entry.store}:${entry.ref}`;
    const prior = seen.get(key);
    if (prior !== undefined) {
      problems.push({
        type: prior === entry.hash ? "DUPLICATE_REF" : "CONFLICTING_HASH",
        store: entry.store,
        ref: entry.ref,
      });
    } else {
      seen.set(key, entry.hash);
    }
  }
  for (const store of REQUIRED_STORES) {
    if (!entries.some((e) => e.store === store)) problems.push({ type: "MISSING_STORE", store });
  }
  return problems;
}

export function buildBackupManifest(
  snapshotId: string,
  createdAt: number,
  entries: readonly BackupEntry[],
): { manifest: BackupManifest; problems: ManifestProblem[] } {
  const problems = validateManifest(entries);
  const manifest: BackupManifest = {
    snapshotId,
    createdAt,
    entries: [...entries],
    totalBytes: entries.reduce((acc, e) => acc + (Number.isInteger(e.bytes) && e.bytes > 0 ? e.bytes : 0), 0),
    manifestHash: manifestHash(entries),
  };
  return { manifest, problems };
}

export type RestoreStepKind =
  | "VERIFY_MANIFEST"
  | "RESTORE_POSTGRES"
  | "RESTORE_BLOBS"
  | "REPLAY_JOURNAL"
  | "RECONCILE_EFFECTS"
  | "UNBLOCK_VERIFIED";

export interface RestorePlan {
  /** False when the manifest has any problem; the plan then stops at VERIFY_MANIFEST. */
  ready: boolean;
  problems: ManifestProblem[];
  steps: RestoreStepKind[];
  /** Journal entries recorded after the snapshot that must be replayed, in order. */
  journalTailCount: number;
  /** Stores that stay blocked after restore because they failed verification. */
  blockedStores: BackupStore[];
}

/**
 * Build the restore plan. Order is contractual: verify the manifest,
 * restore PostgreSQL, restore Blobs, replay the independent journal tail
 * (intents/receipts written after the snapshot), reconcile external
 * effects, and only then unblock what verified. `verifiedStores` is the
 * caller's post-restore hash-check result; a required store that is
 * absent from it stays blocked — selectively, never silently.
 */
export function planRestore(
  manifest: BackupManifest,
  journalTailCount: number,
  verifiedStores: readonly BackupStore[],
): RestorePlan {
  const problems = validateManifest(manifest.entries);
  if (manifest.manifestHash !== manifestHash(manifest.entries)) {
    // A stored hash that does not match the entries is manifest tampering,
    // not an entry conflict: report it with its own type (audit A-03).
    problems.push({ type: "MANIFEST_HASH_MISMATCH" });
  }
  const blockedStores = REQUIRED_STORES.filter((s) => !verifiedStores.includes(s));
  if (problems.length > 0) {
    return { ready: false, problems, steps: ["VERIFY_MANIFEST"], journalTailCount, blockedStores };
  }
  return {
    ready: blockedStores.length === 0,
    problems,
    steps: [
      "VERIFY_MANIFEST",
      "RESTORE_POSTGRES",
      "RESTORE_BLOBS",
      "REPLAY_JOURNAL",
      "RECONCILE_EFFECTS",
      "UNBLOCK_VERIFIED",
    ],
    journalTailCount,
    blockedStores,
  };
}
