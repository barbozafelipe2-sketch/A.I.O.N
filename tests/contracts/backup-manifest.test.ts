import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildBackupManifest,
  manifestHash,
  planRestore,
  reconcileRestored,
  validateManifest,
  type BackupEntry,
} from "../../src/server/operations/backup-manifest.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

function entries(): BackupEntry[] {
  return [
    { store: "POSTGRES", ref: "db/full", hash: hash("pg"), bytes: 1000, capturedAt: 1 },
    { store: "BLOBS", ref: "objects/", hash: hash("blobs"), bytes: 2000, capturedAt: 1 },
    { store: "JOURNAL", ref: "journal/seg-1", hash: hash("journal"), bytes: 300, capturedAt: 1 },
  ];
}

describe("backup manifest", () => {
  it("a complete manifest has no problems and a stable hash", () => {
    const { manifest, problems } = buildBackupManifest("snap-1", 10, entries());
    expect(problems).toEqual([]);
    expect(manifest.totalBytes).toBe(3300);
    expect(manifest.manifestHash).toBe(manifestHash(entries()));
  });

  it("flags a missing required store", () => {
    const problems = validateManifest(entries().filter((e) => e.store !== "JOURNAL"));
    expect(problems).toContainEqual({ type: "MISSING_STORE", store: "JOURNAL" });
  });

  it("flags duplicate refs and conflicting hashes — zero duplication is enforced", () => {
    const dup = [...entries(), { ...entries()[0]! }];
    expect(validateManifest(dup)).toContainEqual({ type: "DUPLICATE_REF", store: "POSTGRES", ref: "db/full" });
    const conflict = [...entries(), { ...entries()[0]!, hash: hash("other") }];
    expect(validateManifest(conflict)).toContainEqual({
      type: "CONFLICTING_HASH",
      store: "POSTGRES",
      ref: "db/full",
    });
  });

  it("flags a malformed hash", () => {
    const bad = entries().map((e) => (e.store === "BLOBS" ? { ...e, hash: "xyz" } : e));
    expect(validateManifest(bad)).toContainEqual({ type: "INVALID_HASH", store: "BLOBS", ref: "objects/" });
  });
});

describe("restore plan", () => {
  it("rejects a forged total, unsafe size or invalid replay count before planning",()=>{
    const {manifest}=buildBackupManifest("snap-1",10,entries());
    expect(planRestore({...manifest,totalBytes:2},0,["POSTGRES","BLOBS","JOURNAL"]).ready).toBe(false);
    expect(planRestore(manifest,-1,["POSTGRES","BLOBS","JOURNAL"]).ready).toBe(false);
    expect(planRestore(manifest,1.5,["POSTGRES","BLOBS","JOURNAL"]).ready).toBe(false);
    const forged=buildBackupManifest("snap-2",10,entries().map(e=>({...e,bytes:Number.MAX_SAFE_INTEGER+1})));
    expect(forged.problems.length).toBeGreaterThan(0);
    expect(planRestore(forged.manifest,0,["POSTGRES","BLOBS","JOURNAL"]).ready).toBe(false);
  });
  it("orders verify -> postgres -> blobs -> journal replay -> reconcile -> unblock", () => {
    const { manifest } = buildBackupManifest("snap-1", 10, entries());
    const plan = planRestore(manifest, 4, ["POSTGRES", "BLOBS", "JOURNAL"]);
    expect(plan.ready).toBe(true);
    expect(plan.steps).toEqual([
      "VERIFY_MANIFEST",
      "RESTORE_POSTGRES",
      "RESTORE_BLOBS",
      "REPLAY_JOURNAL",
      "RECONCILE_EFFECTS",
      "UNBLOCK_VERIFIED",
    ]);
    expect(plan.journalTailCount).toBe(4);
  });

  it("keeps an unverified store blocked — selectively, never silently", () => {
    const { manifest } = buildBackupManifest("snap-1", 10, entries());
    const plan = planRestore(manifest, 0, ["POSTGRES", "BLOBS"]);
    expect(plan.ready).toBe(false);
    expect(plan.blockedStores).toEqual(["JOURNAL"]);
  });

  it("a tampered manifest stops at verification", () => {
    const { manifest } = buildBackupManifest("snap-1", 10, entries());
    const tampered = { ...manifest, entries: entries().map((e) => (e.store === "BLOBS" ? { ...e, bytes: 9999 } : e)) };
    const plan = planRestore(tampered, 0, ["POSTGRES", "BLOBS", "JOURNAL"]);
    expect(plan.ready).toBe(false);
    expect(plan.steps).toEqual(["VERIFY_MANIFEST"]);
  });
});

describe("audit regressions (2026-12-13)", () => {
  it("A-02: manifestHash is a function of the entry set, not of input order (duplicate refs included)", () => {
    const [pg, blobs, journal] = entries() as [BackupEntry, BackupEntry, BackupEntry];
    const dupConflict = { ...pg, hash: hash("other"), bytes: 5, capturedAt: 2 };
    const a = [pg, blobs, journal, dupConflict];
    const b = [dupConflict, journal, blobs, pg];
    expect(manifestHash(a)).toBe(manifestHash(b));
  });

  it("A-03: a tampered manifestHash is reported as MANIFEST_HASH_MISMATCH, not an entry conflict", () => {
    const { manifest } = buildBackupManifest("snap-1", 10, entries());
    const tampered = { ...manifest, manifestHash: hash("forged") };
    const plan = planRestore(tampered, 0, ["POSTGRES", "BLOBS", "JOURNAL"]);
    expect(plan.ready).toBe(false);
    expect(plan.problems).toContainEqual({ type: "MANIFEST_HASH_MISMATCH" });
    expect(plan.steps).toEqual(["VERIFY_MANIFEST"]);
  });
});

describe("restore reconciliation", () => {
  it("never marks a duplicate observation clean, even with identical content", () => {
    const expected = entries();
    const pg = expected[0]!;
    expect(reconcileRestored(expected, expected).clean).toBe(true);
    const result = reconcileRestored(expected, [...expected, { ...pg }]);
    expect(result.clean).toBe(false);
    expect(result.divergences).toContainEqual({
      type: "DUPLICATE_OBSERVATION", store: pg.store, ref: pg.ref,
    });
    expect(result.stores.find((store) => store.store === "POSTGRES")?.verified).toBe(false);
    expect(result.stores.find((store) => store.store === "BLOBS")?.verified).toBe(true);
  });
});
