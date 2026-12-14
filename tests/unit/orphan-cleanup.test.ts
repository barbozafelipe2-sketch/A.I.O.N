import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PrivateObjectStore, privateObjectKey, type ImmutableBlobDriver } from "../../src/server/storage/private-object-store";
import { runOrphanCleanup, type OrphanCandidate, type OrphanCleanupStore } from "../../src/server/storage/orphan-cleanup";

const userId = "11111111-1111-4111-8111-111111111111";
const uploadId = "22222222-2222-4222-8222-222222222222";
const digest = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function fixture() {
  const data = new Map<string, ArrayBuffer>();
  const driver: ImmutableBlobDriver & { delete: (k: string) => Promise<void> } = {
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => {
      if (data.has(k)) return { modified: false };
      data.set(k, v);
      return { modified: true };
    },
    delete: async (k) => {
      data.delete(k);
    },
  };
  const objects = new PrivateObjectStore(driver, 1024);
  return { data, objects };
}

function candidateWith(parts: readonly { partNo: number; content: string }[], objects: PrivateObjectStore) {
  return (async () => {
    const built = [];
    for (const part of parts) {
      const bytes = new TextEncoder().encode(part.content);
      const sha = digest(bytes);
      await objects.put({ userId, objectId: uploadId, partNo: part.partNo }, bytes);
      built.push({ partNo: part.partNo, byteSize: bytes.byteLength, sha256: sha, storageKey: privateObjectKey({ userId, objectId: uploadId, partNo: part.partNo }, sha) });
    }
    const candidate: OrphanCandidate = {
      uploadId, userId, artifactId: "33333333-3333-4333-8333-333333333333",
      previousStatus: "STAGING", parts: built,
    };
    return candidate;
  })();
}

describe("orphan upload cleanup (Fase 07)", () => {
  it("deletes every part blob before marking the upload cleaned and reports released bytes", async () => {
    const { data, objects } = fixture();
    const candidate = await candidateWith([{ partNo: 1, content: "abc" }, { partNo: 2, content: "defg" }], objects);
    const cleaned: OrphanCandidate[] = [];
    const store: OrphanCleanupStore = {
      listCandidates: async () => [candidate],
      markCleaned: async (c) => {
        // Physical deletion must already have happened at this point.
        expect(data.size).toBe(0);
        cleaned.push(c);
      },
    };
    const result = await runOrphanCleanup(store, objects);
    expect(result).toMatchObject({ uploadsCleaned: 1, partsDeleted: 2, bytesReleased: 7, failures: [] });
    expect(cleaned).toHaveLength(1);
  });

  it("skips pending parts (reserved in SQL, never written) and keeps going", async () => {
    const { objects } = fixture();
    const candidate = await candidateWith([{ partNo: 1, content: "abc" }], objects);
    const withPending: OrphanCandidate = {
      ...candidate,
      parts: [...candidate.parts, { partNo: 2, byteSize: 4, sha256: "0".repeat(64), storageKey: "pending:v1/x" }],
    };
    let marked = false;
    const store: OrphanCleanupStore = {
      listCandidates: async () => [withPending],
      markCleaned: async () => {
        marked = true;
      },
    };
    const result = await runOrphanCleanup(store, objects);
    expect(result.uploadsCleaned).toBe(1);
    expect(result.partsDeleted).toBe(1);
    expect(marked).toBe(true);
  });

  it("aborts only the failing upload when a part key does not match its scope", async () => {
    const { objects } = fixture();
    const good = await candidateWith([{ partNo: 1, content: "abc" }], objects);
    const bad: OrphanCandidate = {
      uploadId: "44444444-4444-4444-8444-444444444444", userId,
      artifactId: "55555555-5555-4555-8555-555555555555", previousStatus: "CANCELLED",
      parts: [{ partNo: 1, byteSize: 3, sha256: digest(new TextEncoder().encode("abc")), storageKey: "v1/wrong/key" }],
    };
    const cleaned: string[] = [];
    const store: OrphanCleanupStore = {
      listCandidates: async () => [bad, good],
      markCleaned: async (c) => {
        cleaned.push(c.uploadId);
      },
    };
    const result = await runOrphanCleanup(store, objects);
    expect(result.uploadsCleaned).toBe(1);
    expect(result.failures).toEqual([{ uploadId: bad.uploadId, code: "PART_SCOPE_MISMATCH" }]);
    expect(cleaned).toEqual([good.uploadId]);
  });

  it("rejects an invalid limit before touching the store", async () => {
    const { objects } = fixture();
    const store: OrphanCleanupStore = { listCandidates: async () => [], markCleaned: async () => {} };
    await expect(runOrphanCleanup(store, objects, { limit: 0 })).rejects.toThrow("CLEANUP_LIMIT_INVALID");
  });
});
