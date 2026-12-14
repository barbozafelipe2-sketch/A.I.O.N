import { describe, expect, it } from "vitest";
import { createPrivateBackupCapsule, restorePlanDigest } from "../../src/server/operations/private-backup-capsule.js";

describe("private backup capsule", () => {
  it("restores encrypted synthetic bytes and never dispatches or stages tampered inputs", async () => {
    const items = new Map<string, Uint8Array>();
    const service = createPrivateBackupCapsule({
      async create(key, bytes) { if (items.has(key)) throw new Error("EXISTS"); items.set(key, bytes); },
      async get(key) { return items.get(key) ?? null; },
    }, Buffer.alloc(32, 9));
    const scope = { ownerId:"owner",sourceId:"source",snapshotId:"snapshot",cutoffMs:1 };
    const captured = await service.capture(scope, {
      async *readApproved() {
        for (const store of ["POSTGRES", "BLOBS", "JOURNAL"] as const)
          yield { store, ref:"record", bytes:Buffer.from("synthetic-"+store) };
      },
    });
    expect(captured.chunkCount).toBe(3);
    expect(await service.inspect(scope,captured.capsuleSha256)).toMatchObject({status:"ARCHIVE_VERIFIED",chunkCount:3,dispatchEnabled:false});
    await expect(service.inspect({...scope,ownerId:"foreign"},captured.capsuleSha256)).rejects.toThrow();
    expect([...items.values()].some(x=>Buffer.from(x).includes("synthetic-"))).toBe(false);
    const plan = {...scope,targetId:"empty",expiresMs:9,capsuleSha256:captured.capsuleSha256};
    let reserved = 0, commits = 0, aborts = 0, canConsume = true, broken = false;
    const permit = { async consume(owner: string, digest: string) {
      expect(owner).toBe(scope.ownerId);
      expect(digest).toBe(restorePlanDigest(plan));
      if (!canConsume) return false;
      canConsume = false;
      return true;
    } };
    const target = { async beginEmptyQuarantine() {
      reserved++;
      const stage = new Map<string, Uint8Array>();
      return {
        async put(slice: { store:string; bytes:Uint8Array }) { stage.set(slice.store,slice.bytes); },
        async read(store: string) { return broken ? Buffer.from("wrong") : stage.get(store) ?? null; },
        async commitQuarantined() { expect(stage.size).toBe(3); commits++; },
        async abort() { stage.clear(); aborts++; },
      };
    } };
    expect((await service.restore(plan,permit,target,()=>2)).dispatchEnabled).toBe(false);
    await expect(service.restore(plan,permit,target,()=>2)).rejects.toThrow("RESTORE_PERMIT_UNAVAILABLE");
    broken=true; canConsume=true;
    await expect(service.restore(plan,permit,target,()=>2)).rejects.toThrow("TARGET_DIGEST_MISMATCH");
    expect([reserved,commits,aborts]).toEqual([3,1,2]);
    const key=[...items.keys()].find(k=>k.includes("/BLOBS/"))!;
    const corrupted=Buffer.from(items.get(key)!);
    corrupted[15]=corrupted[15]!^1;
    items.set(key,corrupted);
    await expect(service.inspect(scope,captured.capsuleSha256)).rejects.toThrow();
    await expect(service.restore(plan,permit,target,()=>2)).rejects.toThrow();
    await expect(service.restore({...plan,targetId:"source"},permit,target,()=>2)).rejects.toThrow("INVALID_RESTORE_PLAN");
    expect(reserved).toBe(3);
  });
});
