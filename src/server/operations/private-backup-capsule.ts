import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { buildBackupManifest, type BackupEntry, type BackupStore } from "./backup-manifest.js";

const STORES = ["POSTGRES", "BLOBS", "JOURNAL"] as const;
const ID = /^[A-Za-z0-9_-]{1,96}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const MAX_CHUNK = 1024 * 1024;
const MAX_TOTAL = 16 * MAX_CHUNK;
const MAX_CHUNKS = 128;
type Scope = { ownerId: string; sourceId: string; snapshotId: string; cutoffMs: number };
type Slice = { store: BackupStore; ref: string; bytes: Uint8Array };
type Capsule = Scope & { entries: BackupEntry[]; manifestHash: string };
type Plan = Scope & { targetId: string; capsuleSha256: string; expiresMs: number };
type Stage = { put(slice: Slice): Promise<void>; read(store: BackupStore, ref: string): Promise<Uint8Array | null>;
  commitQuarantined(): Promise<void>; abort(): Promise<void> };
export interface PrivateArchive {
  // Implementations must use owner-scoped private storage and immutable create-if-absent writes.
  create(key: string, ciphertext: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
}
export interface ApprovedSnapshotSource {
  // The operator-supplied source must coordinate one consistent cutoff across all stores,
  // project only approved owner data, and explicitly emit empty markers for empty stores.
  // No session/credential/secret tables or replay-ready work may be exported.
  readApproved(scope: Readonly<Scope>): AsyncIterable<Slice>;
}
export interface IsolatedRestoreTarget {
  // The trusted adapter must atomically attest isolation/emptiness and reserve the target.
  // Staged bytes must be private and invisible until commit; failure must discard staging.
  beginEmptyQuarantine(plan: Readonly<Plan>): Promise<Stage | null>;
}
export interface RestorePermit {
  // Trusted store must atomically consume the exact, unrevoked plan after positive target fencing.
  consume(ownerId: string, planSha256: string, nowMs: number): Promise<boolean>;
}

const sha = (x: Uint8Array | string) => createHash("sha256").update(x).digest("hex");
const safeTime = (x: number) => Number.isSafeInteger(x) && x >= 0;
const checkedScope = (s: Scope): Scope => {
  if (![s.ownerId,s.sourceId,s.snapshotId].every(x=>typeof x==="string" && ID.test(x)) || !safeTime(s.cutoffMs))
    throw new Error("INVALID_BACKUP_SCOPE");
  return {ownerId:s.ownerId,sourceId:s.sourceId,snapshotId:s.snapshotId,cutoffMs:s.cutoffMs};
};
function seal(key: Buffer, context: string, bytes: Uint8Array) {
  const iv=randomBytes(12), cipher=createCipheriv("aes-256-gcm",key,iv);
  cipher.setAAD(Buffer.from(context));
  return Buffer.concat([iv,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);
}
function open(key: Buffer, context: string, boxed: Uint8Array | null) {
  if (!boxed || boxed.byteLength<28 || boxed.byteLength>MAX_CHUNK+28) throw new Error("ARCHIVE_CHUNK_UNAVAILABLE");
  const decipher=createDecipheriv("aes-256-gcm",key,boxed.subarray(0,12));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(boxed.subarray(-16));
  return Buffer.concat([decipher.update(boxed.subarray(12,-16)),decipher.final()]);
}
const prefix = (s: Scope) => ["aion-capsule-v1", s.ownerId,s.sourceId,s.snapshotId].join("/");
const path = (s: Scope, store: BackupStore, ref: string) => [prefix(s),store,ref].join("/");
const validRef = (s: Slice) => STORES.includes(s.store) && typeof s.ref==="string" && ID.test(s.ref);
export function restorePlanDigest(plan: Plan): string {
  const scope=checkedScope(plan);
  if (typeof plan.targetId!=="string" || !ID.test(plan.targetId) || plan.targetId===scope.sourceId ||
      !DIGEST.test(plan.capsuleSha256) || !safeTime(plan.expiresMs) || plan.expiresMs<=scope.cutoffMs)
    throw new Error("INVALID_RESTORE_PLAN");
  return sha(JSON.stringify([scope,plan.targetId,plan.capsuleSha256,plan.expiresMs]));
}
export function createPrivateBackupCapsule(archive: PrivateArchive, encryptionKey: Uint8Array) {
  if (encryptionKey.byteLength!==32) throw new Error("BACKUP_KEY_UNAVAILABLE");
  const key=Buffer.from(encryptionKey);
  async function verifyArchive(p:Scope,anchor:string){
    if(typeof anchor!=="string"||!DIGEST.test(anchor))throw new Error("RESTORE_ANCHOR_MISMATCH");
    const name=prefix(p)+"/manifest";
    const bytes=open(key,name,await archive.get(name));
    if (sha(bytes)!==anchor) throw new Error("RESTORE_ANCHOR_MISMATCH");
    const capsule=JSON.parse(bytes.toString("utf8")) as Capsule;
    if (JSON.stringify(checkedScope(capsule))!==JSON.stringify(checkedScope(p)) ||
        !Array.isArray(capsule.entries) || capsule.entries.length>MAX_CHUNKS) throw new Error("BACKUP_MANIFEST_INVALID");
    const {manifest,problems}=buildBackupManifest(p.snapshotId,p.cutoffMs,capsule.entries);
    if (problems.length || manifest.manifestHash!==capsule.manifestHash || manifest.totalBytes>MAX_TOTAL)
      throw new Error("BACKUP_MANIFEST_INVALID");
    const validated: Slice[]=[];
    for (const e of capsule.entries) {
      if (!STORES.includes(e.store) || !ID.test(e.ref) || e.bytes>MAX_CHUNK || e.capturedAt!==p.cutoffMs)
        throw new Error("BACKUP_ENTRY_INVALID");
      const name=path(p,e.store,e.ref);
      const data=open(key,name,await archive.get(name));
      if (data.length!==e.bytes || sha(data)!==e.hash) throw new Error("BACKUP_ENTRY_INVALID");
      validated.push({store:e.store,ref:e.ref,bytes:data});
    }

    return {validated,manifest};
  }
  return {
    /** Local, read-only integrity evidence; no target, permit, journal replay or external call. */
    async inspect(input:Scope,anchor:string) {
      const scope=checkedScope(input);
      const {manifest}=await verifyArchive(scope,anchor);
      return {status:"ARCHIVE_VERIFIED" as const, snapshotId:scope.snapshotId,
        capsuleSha256:anchor, totalBytes:manifest.totalBytes, chunkCount:manifest.entries.length,
        dispatchEnabled:false as const};
    },
    async capture(input: Scope, source: ApprovedSnapshotSource) {
      const scope=checkedScope(input);
      const entries: BackupEntry[]=[];
      const seen=new Set<string>();
      let total=0;
      for await (const chunk of source.readApproved(Object.freeze({...scope}))) {
        if (!validRef(chunk) || !(chunk.bytes instanceof Uint8Array) || chunk.bytes.byteLength>MAX_CHUNK ||
            entries.length>=MAX_CHUNKS || (total+=chunk.bytes.byteLength)>MAX_TOTAL)
          throw new Error("BACKUP_CHUNK_LIMIT");
        const name=path(scope,chunk.store,chunk.ref);
        if (seen.has(name)) throw new Error("DUPLICATE_BACKUP_CHUNK");
        seen.add(name);
        const bytes=Buffer.from(chunk.bytes);
        entries.push({store:chunk.store,ref:chunk.ref,hash:sha(bytes),bytes:bytes.length,capturedAt:scope.cutoffMs});
        await archive.create(name,seal(key,name,bytes));
      }
      const {manifest,problems}=buildBackupManifest(scope.snapshotId,scope.cutoffMs,entries);
      if (problems.length) throw new Error("BACKUP_STORE_MISSING");
      const capsule: Capsule={...scope,entries,manifestHash:manifest.manifestHash};
      const bytes=Buffer.from(JSON.stringify(capsule));
      const name=prefix(scope)+"/manifest";
      await archive.create(name,seal(key,name,bytes));
      return {capsuleSha256:sha(bytes),totalBytes:total,chunkCount:entries.length};
    },
    async restore(plan: Plan, permit: RestorePermit, target: IsolatedRestoreTarget, clock = Date.now) {
      const p=Object.freeze({...plan,...checkedScope(plan)});
      const planSha256=restorePlanDigest(p);
      if (p.expiresMs<=clock()) throw new Error("RESTORE_PLAN_EXPIRED");
      const {validated}=await verifyArchive(p,p.capsuleSha256);
      const stage=await target.beginEmptyQuarantine(p);
      if (!stage) throw new Error("TARGET_NOT_EMPTY_OR_ISOLATED");
      try {
        const now=clock();
        if (p.expiresMs<=now || !await permit.consume(p.ownerId,planSha256,now))
          throw new Error("RESTORE_PERMIT_UNAVAILABLE");
        for (const store of STORES) {
          for (const slice of validated.filter(x=>x.store===store)) {
            const digest=sha(slice.bytes);
            await stage.put({...slice,bytes:Buffer.from(slice.bytes)});
            const observed=await stage.read(slice.store,slice.ref);
            if (!observed || sha(observed)!==digest) throw new Error("TARGET_DIGEST_MISMATCH");
          }
        }
        await stage.commitQuarantined();
      } catch (error) {
        await stage.abort();
        throw error;
      }
      return {status:"RESTORED_IN_QUARANTINE" as const, planSha256, dispatchEnabled:false as const};
    },
  };
}
