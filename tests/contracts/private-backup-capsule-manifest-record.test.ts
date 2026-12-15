import { describe, expect, it } from "vitest";
import {
  createPrivateBackupCapsule,
  type IsolatedRestoreTarget,
  type PrivateArchive,
  type RestorePermit,
} from "../../src/server/operations/private-backup-capsule.js";

/**
 * Manifest record separation (Fase 09–10): the backup's index lives in
 * its own sealed record (`<prefix>/index`), readable without touching
 * the restorable copy, and restores bind record and sealed copy
 * together before any target is reserved. All stores are in-memory
 * doubles; nothing here touches a hosted environment.
 */

const KEY = Buffer.alloc(32, 7);
const SCOPE = { ownerId: "owner", sourceId: "source", snapshotId: "snap", cutoffMs: 1_000 };

class MemoryArchive implements PrivateArchive {
  items = new Map<string, Uint8Array>();
  gets: string[] = [];
  async create(key: string, bytes: Uint8Array) {
    if (this.items.has(key)) throw new Error("EXISTS");
    this.items.set(key, bytes);
  }
  async get(key: string) {
    this.gets.push(key);
    return this.items.get(key) ?? null;
  }
  keyWithSuffix(suffix: string) {
    return [...this.items.keys()].find((k) => k.endsWith(suffix));
  }
  hasSuffix(suffix: string) {
    return this.keyWithSuffix(suffix) !== undefined;
  }
}

function makePermit() {
  let canConsume = true;
  const permit: RestorePermit = {
    async consume() {
      if (!canConsume) return false;
      canConsume = false;
      return true;
    },
  };
  return permit;
}

function makeTarget() {
  const state = { reserved: 0, commits: 0, aborts: 0 };
  const target: IsolatedRestoreTarget = {
    async beginEmptyQuarantine() {
      state.reserved += 1;
      const stage = new Map<string, Uint8Array>();
      const keyOf = (store: string, ref: string) => `${store}:${ref}`;
      return {
        async put(slice) {
          stage.set(keyOf(slice.store, slice.ref), Buffer.from(slice.bytes));
        },
        async read(store, ref) {
          return stage.get(keyOf(store, ref)) ?? null;
        },
        async commitQuarantined() {
          state.commits += 1;
        },
        async abort() {
          stage.clear();
          state.aborts += 1;
        },
      };
    },
  };
  return { target, state };
}

function sourceOf(slices: { store: "POSTGRES" | "BLOBS" | "JOURNAL"; ref: string; bytes: Uint8Array }[]) {
  return {
    async *readApproved() {
      for (const s of slices) yield s;
    },
  };
}

const smallSlices = (tag: string) => [
  { store: "POSTGRES" as const, ref: "pg-0", bytes: Buffer.from(`a-${tag}`) },
  { store: "BLOBS" as const, ref: "blob-0", bytes: Buffer.from(`b-${tag}`) },
  { store: "JOURNAL" as const, ref: "jr-0", bytes: Buffer.from(`c-${tag}`) },
];

/** 130 tiny chunks: the 129th forces a second segment (MAX_CHUNKS=128). */
const chainSlices = (tag: string) => [
  ...Array.from({ length: 128 }, (_, i) => ({
    store: "POSTGRES" as const, ref: `pg-${i}`, bytes: Buffer.from(`p${i}-${tag}`),
  })),
  { store: "BLOBS" as const, ref: "blob-0", bytes: Buffer.from(`b-${tag}`) },
  { store: "JOURNAL" as const, ref: "jr-0", bytes: Buffer.from(`j-${tag}`) },
];

describe("capsule manifest record (Fase 09–10)", () => {
  it("reads the single-capsule manifest record without fetching any capsule bytes", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const captured = await service.capture(SCOPE, sourceOf(smallSlices("one")));
    const indexKey = archive.keyWithSuffix("/index");
    expect(indexKey).toBeDefined();
    // The record is sealed like everything else in the archive: the
    // entry refs it indexes never appear as plaintext.
    expect(Buffer.from(archive.items.get(indexKey!)!).includes(Buffer.from("pg-0"))).toBe(false);

    archive.gets.length = 0;
    const record = await service.inspectManifest(SCOPE);
    expect(record).toMatchObject({
      status: "MANIFEST_RECORDED",
      kind: "SINGLE",
      snapshotId: SCOPE.snapshotId,
      anchor: captured.capsuleSha256,
      totalBytes: captured.totalBytes,
      chunkCount: 3,
      segmentCount: 0,
      dispatchEnabled: false,
    });
    // Exactly one fetch happened: the record itself. No chunk, no
    // sealed manifest, nothing of the restorable copy.
    expect(archive.gets).toEqual([indexKey]);
  });

  it("reads the chain manifest record (segment table) without fetching capsules or roots", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const captured = await service.captureChain(SCOPE, sourceOf(chainSlices("one")));
    expect(captured.segmentCount).toBe(2);
    const indexKey = archive.keyWithSuffix("/index");
    expect(indexKey).toBeDefined();

    archive.gets.length = 0;
    const record = await service.inspectManifest(SCOPE);
    expect(record).toMatchObject({
      status: "MANIFEST_RECORDED",
      kind: "CHAIN",
      anchor: captured.chainSha256,
      totalBytes: captured.totalBytes,
      chunkCount: 130,
      segmentCount: 2,
      dispatchEnabled: false,
    });
    expect(archive.gets).toEqual([indexKey]);
  });

  it("a divergent manifest record fails the single-capsule restore before the target is reserved", async () => {
    const archiveA = new MemoryArchive();
    const serviceA = createPrivateBackupCapsule(archiveA, KEY);
    const captured = await serviceA.capture(SCOPE, sourceOf(smallSlices("one")));
    // A second, different backup of the same scope, captured elsewhere:
    // its record is validly sealed for the same record key but describes
    // another copy. Planting it over A's record is exactly the
    // divergence the restore must catch.
    const archiveB = new MemoryArchive();
    const serviceB = createPrivateBackupCapsule(archiveB, KEY);
    await serviceB.capture(SCOPE, sourceOf(smallSlices("two")));
    const indexKey = archiveA.keyWithSuffix("/index")!;
    archiveA.items.set(indexKey, archiveB.items.get(archiveB.keyWithSuffix("/index")!)!);

    const plan = { ...SCOPE, targetId: "isolated", capsuleSha256: captured.capsuleSha256, expiresMs: 9_000 };
    const { target, state } = makeTarget();
    await expect(serviceA.restore(plan, makePermit(), target, () => 2_000))
      .rejects.toThrow("BACKUP_MANIFEST_RECORD_MISMATCH");
    await expect(serviceA.inspect(SCOPE, captured.capsuleSha256))
      .rejects.toThrow("BACKUP_MANIFEST_RECORD_MISMATCH");
    expect(state.reserved).toBe(0);
  });

  it("a divergent manifest record fails the chain restore before the target is reserved", async () => {
    const archiveA = new MemoryArchive();
    const serviceA = createPrivateBackupCapsule(archiveA, KEY);
    const captured = await serviceA.captureChain(SCOPE, sourceOf(chainSlices("one")));
    const archiveB = new MemoryArchive();
    const serviceB = createPrivateBackupCapsule(archiveB, KEY);
    await serviceB.captureChain(SCOPE, sourceOf(chainSlices("two")));
    const indexKey = archiveA.keyWithSuffix("/index")!;
    archiveA.items.set(indexKey, archiveB.items.get(archiveB.keyWithSuffix("/index")!)!);

    const plan = { ...SCOPE, targetId: "isolated", chainSha256: captured.chainSha256, expiresMs: 9_000 };
    const { target, state } = makeTarget();
    await expect(serviceA.restoreChain(plan, makePermit(), target, () => 2_000))
      .rejects.toThrow("BACKUP_MANIFEST_RECORD_MISMATCH");
    expect(state.reserved).toBe(0);
  });

  it("a corrupted manifest record fails closed, never silently ignored", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const captured = await service.capture(SCOPE, sourceOf(smallSlices("one")));
    const indexKey = archive.keyWithSuffix("/index")!;
    const corrupted = Buffer.from(archive.items.get(indexKey)!);
    corrupted[15] = corrupted[15]! ^ 1;
    archive.items.set(indexKey, corrupted);

    await expect(service.inspectManifest(SCOPE)).rejects.toThrow();
    const plan = { ...SCOPE, targetId: "isolated", capsuleSha256: captured.capsuleSha256, expiresMs: 9_000 };
    const { target, state } = makeTarget();
    await expect(service.restore(plan, makePermit(), target, () => 2_000)).rejects.toThrow();
    expect(state.reserved).toBe(0);
  });

  it("a legacy backup without a record stays restorable, and inspectManifest reports it missing", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const captured = await service.capture(SCOPE, sourceOf(smallSlices("one")));
    // Simulate a backup captured before the separation existed.
    archive.items.delete(archive.keyWithSuffix("/index")!);

    await expect(service.inspectManifest(SCOPE)).rejects.toThrow("BACKUP_MANIFEST_RECORD_MISSING");
    expect((await service.inspect(SCOPE, captured.capsuleSha256)).status).toBe("ARCHIVE_VERIFIED");
    const plan = { ...SCOPE, targetId: "isolated", capsuleSha256: captured.capsuleSha256, expiresMs: 9_000 };
    const { target, state } = makeTarget();
    const restored = await service.restore(plan, makePermit(), target, () => 2_000);
    expect(restored.status).toBe("RESTORED_IN_QUARANTINE");
    expect(restored.reconciliation.clean).toBe(true);
    expect(state).toEqual({ reserved: 1, commits: 1, aborts: 0 });
  });

  it("an interrupted chain capture leaves neither a chain anchor nor a manifest record", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const failing = {
      async *readApproved() {
        yield { store: "POSTGRES" as const, ref: "pg-0", bytes: Buffer.from("a") };
        yield { store: "BLOBS" as const, ref: "blob-0", bytes: Buffer.from("b") };
        throw new Error("SOURCE_DIED_MID_CAPTURE");
      },
    };
    await expect(service.captureChain(SCOPE, failing)).rejects.toThrow("SOURCE_DIED_MID_CAPTURE");
    expect(archive.hasSuffix("/chain")).toBe(false);
    expect(archive.hasSuffix("/index")).toBe(false);
  });
});
