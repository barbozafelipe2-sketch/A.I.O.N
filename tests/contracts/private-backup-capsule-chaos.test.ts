import { describe, expect, it } from "vitest";
import {
  createPrivateBackupCapsule,
  restoreChainPlanDigest,
  type IsolatedRestoreTarget,
  type PrivateArchive,
  type RestorePermit,
} from "../../src/server/operations/private-backup-capsule.js";

/**
 * Chaos coverage for the backup capsule (AION-005): interruptions,
 * partial writes and corruption must never produce a backup or a
 * restore that merely LOOKS sound. All stores are in-memory doubles;
 * nothing here touches a hosted environment.
 */

const KEY = Buffer.alloc(32, 7);
const SCOPE = { ownerId: "owner", sourceId: "source", snapshotId: "snap", cutoffMs: 1_000 };

class MemoryArchive implements PrivateArchive {
  items = new Map<string, Uint8Array>();
  createCalls = 0;
  failOnCreateCall = -1;
  async create(key: string, bytes: Uint8Array) {
    this.createCalls += 1;
    if (this.createCalls === this.failOnCreateCall) throw new Error("ARCHIVE_WRITE_FAILED");
    if (this.items.has(key)) throw new Error("EXISTS");
    this.items.set(key, bytes);
  }
  async get(key: string) {
    return this.items.get(key) ?? null;
  }
  hasSuffix(suffix: string) {
    return [...this.items.keys()].some((k) => k.endsWith(suffix));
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

function makeTarget(onSecondRead?: (store: string, ref: string) => Uint8Array | null | undefined) {
  const state = { reserved: 0, commits: 0, aborts: 0 };
  const target: IsolatedRestoreTarget = {
    async beginEmptyQuarantine() {
      state.reserved += 1;
      const stage = new Map<string, Uint8Array>();
      const readCounts = new Map<string, number>();
      const keyOf = (store: string, ref: string) => `${store}:${ref}`;
      return {
        async put(slice) {
          stage.set(keyOf(slice.store, slice.ref), Buffer.from(slice.bytes));
        },
        async read(store, ref) {
          const k = keyOf(store, ref);
          const n = (readCounts.get(k) ?? 0) + 1;
          readCounts.set(k, n);
          if (onSecondRead && n >= 2) {
            const override = onSecondRead(store, ref);
            if (override !== undefined) return override;
          }
          return stage.get(k) ?? null;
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

const mib = (fill: number) => Buffer.alloc(1024 * 1024, fill);

describe("chained backup capsule (AION-005)", () => {
  it("captures and restores a snapshot larger than the single-capsule 16 MiB ceiling", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const slices = [
      ...Array.from({ length: 8 }, (_, i) => ({ store: "POSTGRES" as const, ref: `pg-${i}`, bytes: mib(i + 1) })),
      ...Array.from({ length: 8 }, (_, i) => ({ store: "BLOBS" as const, ref: `blob-${i}`, bytes: mib(i + 21) })),
      ...Array.from({ length: 4 }, (_, i) => ({ store: "JOURNAL" as const, ref: `jr-${i}`, bytes: mib(i + 41) })),
    ];
    // The single-capsule path refuses this snapshot outright.
    await expect(service.capture(SCOPE, sourceOf(slices))).rejects.toThrow("BACKUP_CHUNK_LIMIT");

    // Fresh archive for the chain: the refused capture already wrote
    // chunks under the same create-if-absent paths.
    const chainService = createPrivateBackupCapsule(new MemoryArchive(), KEY);
    const captured = await chainService.captureChain(SCOPE, sourceOf(slices));
    expect(captured.totalBytes).toBe(20 * 1024 * 1024);
    expect(captured.chunkCount).toBe(20);
    expect(captured.segmentCount).toBeGreaterThanOrEqual(2);

    const plan = { ...SCOPE, targetId: "isolated", chainSha256: captured.chainSha256, expiresMs: 9_000 };
    expect(restoreChainPlanDigest(plan)).toMatch(/^[a-f0-9]{64}$/);
    const { target, state } = makeTarget();
    const restored = await chainService.restoreChain(plan, makePermit(), target, () => 2_000);
    expect(restored.status).toBe("RESTORED_IN_QUARANTINE");
    expect(restored.dispatchEnabled).toBe(false);
    expect(restored.reconciliation.clean).toBe(true);
    expect(restored.reconciliation.divergences).toEqual([]);
    const byStore = Object.fromEntries(restored.reconciliation.stores.map((s) => [s.store, s]));
    expect(byStore.POSTGRES).toMatchObject({ expectedEntries: 8, observedEntries: 8, verified: true });
    expect(byStore.BLOBS).toMatchObject({ expectedEntries: 8, observedEntries: 8, verified: true });
    expect(byStore.JOURNAL).toMatchObject({ expectedEntries: 4, observedEntries: 4, verified: true });
    expect(state).toEqual({ reserved: 1, commits: 1, aborts: 0 });
  }, 60_000);

  it("an interrupted capture leaves orphans but no chain anchor, and no restore is possible", async () => {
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
    const plan = { ...SCOPE, targetId: "isolated", chainSha256: "0".repeat(64), expiresMs: 9_000 };
    const { target, state } = makeTarget();
    await expect(service.restoreChain(plan, makePermit(), target, () => 2_000)).rejects.toThrow();
    expect(state.reserved).toBe(0);
  });

  it("a partial archive write during capture aborts without an anchor", async () => {
    const archive = new MemoryArchive();
    archive.failOnCreateCall = 3;
    const service = createPrivateBackupCapsule(archive, KEY);
    const slices = [
      { store: "POSTGRES" as const, ref: "pg-0", bytes: Buffer.from("a") },
      { store: "BLOBS" as const, ref: "blob-0", bytes: Buffer.from("b") },
      { store: "JOURNAL" as const, ref: "jr-0", bytes: Buffer.from("c") },
    ];
    await expect(service.captureChain(SCOPE, sourceOf(slices))).rejects.toThrow("ARCHIVE_WRITE_FAILED");
    expect(archive.hasSuffix("/chain")).toBe(false);
  });

  it("a corrupted root manifest is rejected before the target is reserved", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const slices = [
      { store: "POSTGRES" as const, ref: "pg-0", bytes: Buffer.from("a") },
      { store: "BLOBS" as const, ref: "blob-0", bytes: Buffer.from("b") },
      { store: "JOURNAL" as const, ref: "jr-0", bytes: Buffer.from("c") },
    ];
    const captured = await service.captureChain(SCOPE, sourceOf(slices));
    const rootKey = [...archive.items.keys()].find((k) => k.endsWith("/chain"))!;
    const corrupted = Buffer.from(archive.items.get(rootKey)!);
    corrupted[15] = corrupted[15]! ^ 1;
    archive.items.set(rootKey, corrupted);
    const plan = { ...SCOPE, targetId: "isolated", chainSha256: captured.chainSha256, expiresMs: 9_000 };
    const { target, state } = makeTarget();
    await expect(service.restoreChain(plan, makePermit(), target, () => 2_000)).rejects.toThrow();
    expect(state.reserved).toBe(0);
  });

  it("a corrupted chunk in a later segment is rejected before staging begins", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const slices = [
      ...Array.from({ length: 16 }, (_, i) => ({ store: "POSTGRES" as const, ref: `pg-${i}`, bytes: mib(i + 1) })),
      { store: "BLOBS" as const, ref: "blob-0", bytes: Buffer.from("tail") },
      { store: "JOURNAL" as const, ref: "jr-0", bytes: Buffer.from("tail") },
    ];
    const captured = await service.captureChain(SCOPE, sourceOf(slices));
    expect(captured.segmentCount).toBe(2);
    const blobKey = [...archive.items.keys()].find((k) => k.includes("/BLOBS/"))!;
    const corrupted = Buffer.from(archive.items.get(blobKey)!);
    corrupted[15] = corrupted[15]! ^ 1;
    archive.items.set(blobKey, corrupted);
    const plan = { ...SCOPE, targetId: "isolated", chainSha256: captured.chainSha256, expiresMs: 9_000 };
    const { target, state } = makeTarget();
    // The tampered ciphertext fails GCM authentication during
    // validation — the restore is rejected before any staging.
    await expect(service.restoreChain(plan, makePermit(), target, () => 2_000)).rejects.toThrow();
    expect(state.reserved).toBe(0);
  }, 60_000);

  it("a target that loses a slice before reconciliation aborts and never commits", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const slices = [
      { store: "POSTGRES" as const, ref: "pg-0", bytes: Buffer.from("a") },
      { store: "BLOBS" as const, ref: "blob-0", bytes: Buffer.from("b") },
      { store: "JOURNAL" as const, ref: "jr-0", bytes: Buffer.from("c") },
    ];
    const captured = await service.captureChain(SCOPE, sourceOf(slices));
    const plan = { ...SCOPE, targetId: "isolated", chainSha256: captured.chainSha256, expiresMs: 9_000 };
    const { target, state } = makeTarget((store, ref) =>
      store === "BLOBS" && ref === "blob-0" ? null : undefined,
    );
    const failure = await service
      .restoreChain(plan, makePermit(), target, () => 2_000)
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    const err = failure as Error & { reconciliation?: { divergences: { type: string; store: string; ref: string }[] } };
    expect(err.message).toBe("RESTORE_RECONCILIATION_FAILED");
    expect(err.reconciliation?.divergences).toContainEqual({
      type: "MISSING_ENTRY",
      store: "BLOBS",
      ref: "blob-0",
    });
    expect(state).toEqual({ reserved: 1, commits: 0, aborts: 1 });
  });

  it("a missing segment manifest is rejected before the target is reserved", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const slices = [
      ...Array.from({ length: 16 }, (_, i) => ({ store: "POSTGRES" as const, ref: `pg-${i}`, bytes: mib(i + 1) })),
      { store: "BLOBS" as const, ref: "blob-0", bytes: Buffer.from("tail") },
      { store: "JOURNAL" as const, ref: "jr-0", bytes: Buffer.from("tail") },
    ];
    const captured = await service.captureChain(SCOPE, sourceOf(slices));
    expect(captured.segmentCount).toBe(2);
    // The whole second segment capsule (its sealed manifest) is gone:
    // the root still names it, so the chain can never verify — the
    // restore must fail during validation, before any target exists.
    const segmentKey = [...archive.items.keys()].find((k) => k.endsWith("/segments/1/manifest"))!;
    archive.items.delete(segmentKey);
    const plan = { ...SCOPE, targetId: "isolated", chainSha256: captured.chainSha256, expiresMs: 9_000 };
    const { target, state } = makeTarget();
    await expect(service.restoreChain(plan, makePermit(), target, () => 2_000)).rejects.toThrow();
    expect(state.reserved).toBe(0);
  }, 60_000);

  it("a missing chunk in a later segment is rejected before the target is reserved", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const slices = [
      ...Array.from({ length: 16 }, (_, i) => ({ store: "POSTGRES" as const, ref: `pg-${i}`, bytes: mib(i + 1) })),
      { store: "BLOBS" as const, ref: "blob-0", bytes: Buffer.from("tail") },
      { store: "JOURNAL" as const, ref: "jr-0", bytes: Buffer.from("tail") },
    ];
    const captured = await service.captureChain(SCOPE, sourceOf(slices));
    expect(captured.segmentCount).toBe(2);
    const chunkKey = [...archive.items.keys()].find((k) => k.includes("/BLOBS/"))!;
    archive.items.delete(chunkKey);
    const plan = { ...SCOPE, targetId: "isolated", chainSha256: captured.chainSha256, expiresMs: 9_000 };
    const { target, state } = makeTarget();
    await expect(service.restoreChain(plan, makePermit(), target, () => 2_000)).rejects.toThrow();
    expect(state.reserved).toBe(0);
  }, 60_000);

  it("a missing root manifest leaves no anchor and no restore is possible", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const slices = [
      { store: "POSTGRES" as const, ref: "pg-0", bytes: Buffer.from("a") },
      { store: "BLOBS" as const, ref: "blob-0", bytes: Buffer.from("b") },
      { store: "JOURNAL" as const, ref: "jr-0", bytes: Buffer.from("c") },
    ];
    const captured = await service.captureChain(SCOPE, sourceOf(slices));
    const rootKey = [...archive.items.keys()].find((k) => k.endsWith("/chain"))!;
    archive.items.delete(rootKey);
    const plan = { ...SCOPE, targetId: "isolated", chainSha256: captured.chainSha256, expiresMs: 9_000 };
    const { target, state } = makeTarget();
    await expect(service.restoreChain(plan, makePermit(), target, () => 2_000)).rejects.toThrow();
    expect(state.reserved).toBe(0);
  });

  it("the single-capsule restore also returns a clean reconciliation report", async () => {
    const archive = new MemoryArchive();
    const service = createPrivateBackupCapsule(archive, KEY);
    const slices = [
      { store: "POSTGRES" as const, ref: "pg-0", bytes: Buffer.from("a") },
      { store: "BLOBS" as const, ref: "blob-0", bytes: Buffer.from("b") },
      { store: "JOURNAL" as const, ref: "jr-0", bytes: Buffer.from("c") },
    ];
    const captured = await service.capture(SCOPE, sourceOf(slices));
    const plan = { ...SCOPE, targetId: "isolated", capsuleSha256: captured.capsuleSha256, expiresMs: 9_000 };
    const { target, state } = makeTarget();
    const restored = await service.restore(plan, makePermit(), target, () => 2_000);
    expect(restored.reconciliation.clean).toBe(true);
    expect(restored.reconciliation.stores).toHaveLength(3);
    expect(restored.reconciliation.stores.every((s) => s.verified)).toBe(true);
    expect(state).toEqual({ reserved: 1, commits: 1, aborts: 0 });
  });
});
