import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createBackupService,
  digestBlobListing,
  digestPostgresTables,
  type BackupPorts,
  type ManifestStore,
} from "../../src/server/operations/backup-service.js";
import type { BackupManifest } from "../../src/server/operations/backup-manifest.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

function ports(overrides: Partial<BackupPorts> = {}): BackupPorts {
  return {
    postgres: { capture: async () => ({ ref: "db/full", hash: hash("pg"), bytes: 1000 }) },
    blobs: { capture: async () => ({ ref: "objects/", hash: hash("blobs"), bytes: 2000 }) },
    journal: { capture: async () => ({ ref: "journal/", hash: hash("journal"), bytes: 300 }) },
    ...overrides,
  };
}

function memoryStore(): ManifestStore & { saved: Map<string, BackupManifest> } {
  const saved = new Map<string, BackupManifest>();
  return {
    saved,
    async put(id, manifest) { saved.set(id, manifest); },
    async get(id) { return saved.get(id) ?? null; },
    async latest() { return [...saved.values()].at(-1) ?? null; },
  };
}

describe("backup service (Fase 09 automation)", () => {
  it("captures all three stores, builds and persists a sound manifest", async () => {
    const store = memoryStore();
    const service = createBackupService(ports(), store);
    const outcome = await service.runBackup("snap-1", 10);
    expect(outcome.problems).toEqual([]);
    expect(outcome.stored).toBe(true);
    expect(outcome.manifest.totalBytes).toBe(3300);
    expect(store.saved.get("snap-1")?.manifestHash).toBe(outcome.manifest.manifestHash);
  });

  it("refuses to persist a manifest whose capture is broken", async () => {
    const store = memoryStore();
    const broken = ports({ journal: { capture: async () => ({ ref: "journal/", hash: "not-a-hash", bytes: 1 }) } });
    const outcome = await createBackupService(broken, store).runBackup("snap-bad", 10);
    expect(outcome.stored).toBe(false);
    expect(outcome.problems).toContainEqual({ type: "INVALID_HASH", store: "JOURNAL", ref: "journal/" });
    expect(store.saved.size).toBe(0);
  });

  it("plans a ready restore only when every live store still matches the manifest", async () => {
    const store = memoryStore();
    const service = createBackupService(ports(), store);
    await service.runBackup("snap-1", 10);
    const verified = await service.verifyAndPlan("snap-1", 0, 20);
    expect(verified?.plan.ready).toBe(true);
    expect(verified?.plan.blockedStores).toEqual([]);

    const drifted = createBackupService(
      ports({ blobs: { capture: async () => ({ ref: "objects/", hash: hash("changed"), bytes: 2001 }) } }),
      store,
    );
    const blocked = await drifted.verifyAndPlan("snap-1", 0, 30);
    expect(blocked?.plan.ready).toBe(false);
    expect(blocked?.plan.blockedStores).toEqual(["BLOBS"]);
  });

  it("returns null for an unknown snapshot instead of inventing a plan", async () => {
    const service = createBackupService(ports(), memoryStore());
    expect(await service.verifyAndPlan("missing", 0, 1)).toBeNull();
  });

  it("digests are order-insensitive and size-summing", () => {
    const a = digestBlobListing([{ key: "b", size: 2, etag: "e2" }, { key: "a", size: 1, etag: "e1" }]);
    const b = digestBlobListing([{ key: "a", size: 1, etag: "e1" }, { key: "b", size: 2, etag: "e2" }]);
    expect(a).toEqual(b);
    expect(a.bytes).toBe(3);
    const t1 = digestPostgresTables([{ table: "users", sizeBytes: 10, rowCount: 1 }]);
    const t2 = digestPostgresTables([{ table: "users", sizeBytes: 11, rowCount: 1 }]);
    expect(t1.hash).not.toBe(t2.hash);
    expect(t1.bytes).toBe(10);
  });
});
