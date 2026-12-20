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

export type PostgresTableInventory={table:string;sizeBytes:number;rowCount:number};
export const MAX_POSTGRES_INVENTORY_TABLES=2048;

export interface BackupEntry {
  store: BackupStore;
  /** Store-local reference (table set, blob prefix, journal segment). No secrets, no signed URLs. */
  ref: string;
  /** SHA-256 hex of the captured content. */
  hash: string;
  bytes: number;
  capturedAt: number;
  tables?:PostgresTableInventory[];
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
  | { type: "INVALID_TABLE_INVENTORY"; store: BackupStore; ref: string }
  | { type: "MANIFEST_HASH_MISMATCH" }
  | { type: "INVALID_MANIFEST_METADATA" };

const SHA256_HEX = /^[0-9a-f]{64}$/;
const REQUIRED_STORES: BackupStore[] = ["POSTGRES", "BLOBS", "JOURNAL"];

function tableRows(tables:readonly PostgresTableInventory[]){
  return [...tables].sort((a,b)=>a.table<b.table?-1:a.table>b.table?1:0)
    .map(t=>[t.table,t.sizeBytes,t.rowCount] as const);
}
const entryRow=(e:BackupEntry)=>[e.store,e.ref,e.hash,e.bytes,e.capturedAt,...(e.tables===undefined?[]:[tableRows(e.tables)])];

function canonicalEntries(entries: readonly BackupEntry[]): string {
  // Total order over the full entry tuple: the canonical form must be a
  // function of the entry SET, never of input order. The previous
  // comparator never returned 0 and ignored hash/bytes/capturedAt, so two
  // manifests with the same entries in different orders could hash
  // differently when a store:ref was duplicated (audit 2026-12-13, A-02).
  const sorted = [...entries].sort((a, b) => {
    const ka = [a.store, a.ref, a.hash, String(a.bytes), String(a.capturedAt),a.tables===undefined?"":JSON.stringify(tableRows(a.tables))];
    const kb = [b.store, b.ref, b.hash, String(b.bytes), String(b.capturedAt),b.tables===undefined?"":JSON.stringify(tableRows(b.tables))];
    for (let i = 0; i < ka.length; i += 1) {
      const a = ka[i] ?? "";
      const b = kb[i] ?? "";
      if (a < b) return -1;
      if (a > b) return 1;
    }
    return 0;
  });
  return JSON.stringify(sorted.map(entryRow));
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
    if (!(entry.bytes >= 0) || !Number.isSafeInteger(entry.bytes)) {
      problems.push({ type: "INVALID_SIZE", store: entry.store, ref: entry.ref });
    }
    if(entry.tables!==undefined){
      const rows=tableRows(entry.tables);
      const bytes=rows.reduce((total,row)=>total+row[1],0);
      if(entry.store!=="POSTGRES"||rows.length>MAX_POSTGRES_INVENTORY_TABLES||
        new Set(rows.map(row=>row[0])).size!==rows.length||rows.some(([name,size,count])=>
          !name||name.length>128||!Number.isSafeInteger(size)||size<0||!Number.isSafeInteger(count)||count<0)||
        !Number.isSafeInteger(bytes)||bytes!==entry.bytes||
        createHash("sha256").update(JSON.stringify(rows)).digest("hex")!==entry.hash)
        problems.push({type:"INVALID_TABLE_INVENTORY",store:entry.store,ref:entry.ref});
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
  if(!Number.isSafeInteger(entries.reduce((sum,e)=>sum+e.bytes,0))||
    entries.some(e=>!Number.isSafeInteger(e.capturedAt)||e.capturedAt<0))
    problems.push({type:"INVALID_MANIFEST_METADATA"});
  return problems;
}

export function buildBackupManifest(
  snapshotId: string,
  createdAt: number,
  entries: readonly BackupEntry[],
): { manifest: BackupManifest; problems: ManifestProblem[] } {
  const problems = validateManifest(entries);
  if(!snapshotId||!Number.isSafeInteger(createdAt)||createdAt<0)
    problems.push({type:"INVALID_MANIFEST_METADATA"});
  const manifest: BackupManifest = {
    snapshotId,
    createdAt,
    entries: [...entries],
    totalBytes: entries.reduce((acc, e) => acc + (Number.isInteger(e.bytes) && e.bytes > 0 ? e.bytes : 0), 0),
    manifestHash: manifestHash(entries),
  };
  return { manifest, problems };
}

export interface StoreReconciliation {
  store: BackupStore;
  expectedEntries: number;
  observedEntries: number;
  expectedBytes: number;
  observedBytes: number;
  /** SHA-256 over the store's canonical [ref, hash, bytes] rows (expected side). */
  expectedDigest: string;
  /** Same canonical digest over what the restore target actually holds. */
  observedDigest: string;
  verified: boolean;
}

export type ReconciliationDivergence =
  | { type: "DUPLICATE_OBSERVATION"; store: BackupStore; ref: string }
  | { type: "MISSING_ENTRY"; store: BackupStore; ref: string }
  | { type: "UNEXPECTED_ENTRY"; store: BackupStore; ref: string }
  | { type: "DIGEST_MISMATCH"; store: BackupStore; ref: string }
  | { type: "SIZE_MISMATCH"; store: BackupStore; ref: string };

export interface ReconciliationReport {
  stores: StoreReconciliation[];
  divergences: ReconciliationDivergence[];
  /** True only when every expected entry was observed intact and nothing extra appeared. */
  clean: boolean;
}

function storeDigest(rows: readonly { ref: string; hash: string; bytes: number }[]): string {
  const sorted = [...rows].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return createHash("sha256")
    .update(JSON.stringify(sorted.map((r) => [r.ref, r.hash, r.bytes])))
    .digest("hex");
}

/**
 * Post-restore reconciliation (AION-005): compare what the manifest says
 * was restored against what the isolated target actually holds, per
 * store, with counts, bytes and a canonical digest on each side. A
 * divergence is reported — never silently absorbed — and a restore may
 * only be treated as sound when the report is clean. This is the
 * evidence a reviewer (restore-review.ts) needs before anyone talks
 * about resuming operation; it unlocks nothing by itself.
 */
export function reconcileRestored(
  expected: readonly BackupEntry[],
  observed: readonly { store: BackupStore; ref: string; hash: string; bytes: number }[],
): ReconciliationReport {
  const divergences: ReconciliationDivergence[] = [];
  const stores: StoreReconciliation[] = [];
  const storeNames = new Set<BackupStore>([
    ...expected.map((e) => e.store),
    ...observed.map((o) => o.store),
  ]);
  for (const store of storeNames) {
    const exp = expected.filter((e) => e.store === store);
    const obs = observed.filter((o) => o.store === store);
    const obsByRef = new Map<string, (typeof obs)[number]>();
    for (const entry of obs) {
      if (obsByRef.has(entry.ref)) {
        divergences.push({ type: "DUPLICATE_OBSERVATION", store, ref: entry.ref });
      } else {
        obsByRef.set(entry.ref, entry);
      }
    }
    const expRefs = new Set(exp.map((e) => e.ref));
    for (const e of exp) {
      const o = obsByRef.get(e.ref);
      if (!o) {
        divergences.push({ type: "MISSING_ENTRY", store, ref: e.ref });
        continue;
      }
      if (o.hash !== e.hash) divergences.push({ type: "DIGEST_MISMATCH", store, ref: e.ref });
      if (o.bytes !== e.bytes) divergences.push({ type: "SIZE_MISMATCH", store, ref: e.ref });
    }
    for (const o of obs) {
      if (!expRefs.has(o.ref)) divergences.push({ type: "UNEXPECTED_ENTRY", store, ref: o.ref });
    }
    const expectedDigest = storeDigest(exp);
    const observedDigest = storeDigest(obs);
    stores.push({
      store,
      expectedEntries: exp.length,
      observedEntries: obs.length,
      expectedBytes: exp.reduce((acc, e) => acc + e.bytes, 0),
      observedBytes: obs.reduce((acc, o) => acc + o.bytes, 0),
      expectedDigest,
      observedDigest,
      verified:
        exp.length === obs.length &&
        expectedDigest === observedDigest &&
        !divergences.some((d) => d.store === store),
    });
  }
  stores.sort((a, b) => (a.store < b.store ? -1 : a.store > b.store ? 1 : 0));
  return { stores, divergences, clean: divergences.length === 0 };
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
  const {manifest:expected,problems}=buildBackupManifest(manifest.snapshotId,manifest.createdAt,manifest.entries);
  if(!Number.isSafeInteger(manifest.totalBytes)||manifest.totalBytes!==expected.totalBytes||
    !Number.isSafeInteger(journalTailCount)||journalTailCount<0)
    problems.push({type:"INVALID_MANIFEST_METADATA"});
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
