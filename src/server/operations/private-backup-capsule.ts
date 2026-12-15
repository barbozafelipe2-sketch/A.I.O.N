import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  buildBackupManifest,
  manifestHash,
  reconcileRestored,
  type BackupEntry,
  type BackupStore,
  type ReconciliationReport,
} from "./backup-manifest.js";

const STORES = ["POSTGRES", "BLOBS", "JOURNAL"] as const;
const ID = /^[A-Za-z0-9_-]{1,96}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const MAX_CHUNK = 1024 * 1024;
export const ARCHIVE_ENVELOPE_MAX_BYTES = MAX_CHUNK + 28;
const MAX_TOTAL = 16 * MAX_CHUNK;
const MAX_CHUNKS = 128;
/**
 * Chained capsules (AION-005): one capsule holds at most MAX_CHUNKS
 * chunks / MAX_TOTAL bytes (16 MiB). A chain packs the snapshot into up
 * to MAX_SEGMENTS sealed segment manifests under one sealed root
 * manifest, so the recoverable total grows to MAX_SEGMENTS x MAX_TOTAL
 * without weakening any per-capsule check. The root manifest is written
 * LAST: segments or chunks without a root are orphans, never a backup.
 */
const MAX_SEGMENTS = 64;
/**
 * Manifest record separation (Fase 09–10): capture additionally writes
 * ONE small sealed record under `<prefix>/index` — the backup's index
 * (identity, kind, anchor, manifest hash, totals and, per kind, the
 * entry list or the segment table) WITHOUT any chunk bytes. Inventory
 * and manifest verification (`inspectManifest`) read only that record,
 * never the restorable copy. Restores and full inspections cross-check
 * the record against the sealed in-capsule manifest/root BEFORE the
 * target is reserved; a divergent record fails closed. Backups captured
 * before the record existed carry none: they stay restorable through
 * the sealed manifest alone (the pre-separation behaviour, kept for
 * compatibility), and `inspectManifest` reports them as
 * BACKUP_MANIFEST_RECORD_MISSING instead of inventing an index.
 */
type ManifestRecord = Scope & {
  kind: "SINGLE" | "CHAIN";
  anchor: string;
  manifestHash: string;
  totalBytes: number;
  chunkCount: number;
  entries: BackupEntry[];
  segments: ChainSegment[];
};
type Scope = { ownerId: string; sourceId: string; snapshotId: string; cutoffMs: number };
type Slice = { store: BackupStore; ref: string; bytes: Uint8Array };
type Capsule = Scope & { entries: BackupEntry[]; manifestHash: string };
type Plan = Scope & { targetId: string; capsuleSha256: string; expiresMs: number };
type ChainSegment = {
  index: number;
  capsuleSha256: string;
  manifestHash: string;
  totalBytes: number;
  chunkCount: number;
};
type ChainRoot = Scope & {
  segments: ChainSegment[];
  manifestHash: string;
  totalBytes: number;
  chunkCount: number;
};
type ChainPlan = Scope & { targetId: string; chainSha256: string; expiresMs: number };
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
  beginEmptyQuarantine(plan: Readonly<Plan> | Readonly<ChainPlan>): Promise<Stage | null>;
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
  if (!boxed || boxed.byteLength<28 || boxed.byteLength>ARCHIVE_ENVELOPE_MAX_BYTES) throw new Error("ARCHIVE_CHUNK_UNAVAILABLE");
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
export function restoreChainPlanDigest(plan: ChainPlan): string {
  const scope=checkedScope(plan);
  if (typeof plan.targetId!=="string" || !ID.test(plan.targetId) || plan.targetId===scope.sourceId ||
      !DIGEST.test(plan.chainSha256) || !safeTime(plan.expiresMs) || plan.expiresMs<=scope.cutoffMs)
    throw new Error("INVALID_RESTORE_PLAN");
  return sha(JSON.stringify([scope,plan.targetId,plan.chainSha256,plan.expiresMs]));
}
const manifestRecordName = (s: Scope) => prefix(s) + "/index";
const sameSegments = (a: readonly ChainSegment[], b: readonly ChainSegment[]): boolean =>
  a.length === b.length && a.every((seg, i) => {
    const other = b[i]!;
    return seg.index === other.index && seg.capsuleSha256 === other.capsuleSha256 &&
      seg.manifestHash === other.manifestHash && seg.totalBytes === other.totalBytes &&
      seg.chunkCount === other.chunkCount;
  });
/**
 * Structural validation of a manifest record read back from the archive.
 * The record must describe exactly the scope it was addressed by, and
 * its own numbers must recompute: for a single capsule the recorded
 * manifest hash is rebuilt from the recorded entries; for a chain the
 * segment table must sum to the recorded totals. Anything else is not
 * an index of this backup.
 */
function parseManifestRecord(scope: Scope, raw: unknown): ManifestRecord {
  const invalid = () => new Error("BACKUP_MANIFEST_RECORD_INVALID");
  if (typeof raw !== "object" || raw === null) throw invalid();
  const record = raw as ManifestRecord;
  if (JSON.stringify(checkedScope(record)) !== JSON.stringify(checkedScope(scope))) throw invalid();
  if (!DIGEST.test(record.anchor) || !DIGEST.test(record.manifestHash) ||
      !safeTime(record.totalBytes) || !safeTime(record.chunkCount)) throw invalid();
  const entries = Array.isArray(record.entries) ? record.entries : [];
  const segments = Array.isArray(record.segments) ? record.segments : [];
  if (record.kind === "SINGLE") {
    if (segments.length !== 0 || entries.length < 1 || entries.length > MAX_CHUNKS ||
        record.chunkCount !== entries.length) throw invalid();
    for (const e of entries) {
      if (!STORES.includes(e.store) || !ID.test(e.ref) || !DIGEST.test(e.hash) ||
          !safeTime(e.bytes) || e.bytes > MAX_CHUNK || e.capturedAt !== scope.cutoffMs) throw invalid();
    }
    const { manifest, problems } = buildBackupManifest(scope.snapshotId, scope.cutoffMs, entries);
    if (problems.length || manifest.manifestHash !== record.manifestHash ||
        manifest.totalBytes !== record.totalBytes) throw invalid();
  } else if (record.kind === "CHAIN") {
    if (entries.length !== 0 || segments.length < 1 || segments.length > MAX_SEGMENTS) throw invalid();
    let totalBytes = 0, chunkCount = 0;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      if (seg.index !== i || !DIGEST.test(seg.capsuleSha256) || !DIGEST.test(seg.manifestHash) ||
          !safeTime(seg.totalBytes) || !safeTime(seg.chunkCount) ||
          seg.chunkCount < 1 || seg.chunkCount > MAX_CHUNKS) throw invalid();
      totalBytes += seg.totalBytes;
      chunkCount += seg.chunkCount;
    }
    if (totalBytes !== record.totalBytes || chunkCount !== record.chunkCount) throw invalid();
  } else throw invalid();
  return { ...checkedScope(record), kind: record.kind, anchor: record.anchor,
    manifestHash: record.manifestHash, totalBytes: record.totalBytes,
    chunkCount: record.chunkCount, entries, segments };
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
  async function readManifestRecord(scope:Scope): Promise<ManifestRecord | null> {
    const name=manifestRecordName(scope);
    const boxed=await archive.get(name);
    if (boxed===null) return null;
    // A present but unreadable or malformed record is corruption, not
    // absence: open()/parseManifestRecord throw and the caller fails closed.
    const bytes=open(key,name,boxed);
    let parsed: unknown;
    try { parsed=JSON.parse(bytes.toString("utf8")); } catch { throw new Error("BACKUP_MANIFEST_RECORD_INVALID"); }
    return parseManifestRecord(scope,parsed);
  }
  async function writeManifestRecord(record: ManifestRecord) {
    const name=manifestRecordName(record);
    await archive.create(name,seal(key,name,Buffer.from(JSON.stringify(record))));
  }
  /**
   * Binding between the separate manifest record and the sealed copy.
   * No record = a backup captured before the separation existed; the
   * sealed-manifest verification the caller already ran remains the
   * binding check for it. A record that exists but disagrees with the
   * sealed manifest/root — kind, anchor, hash, totals or the segment
   * table — is a divergence and fails closed here, before any target
   * is reserved.
   */
  async function assertManifestRecord(scope:Scope, expected: {
    kind: "SINGLE" | "CHAIN"; anchor: string; manifestHash: string;
    totalBytes: number; chunkCount: number; segments: ChainSegment[];
  }) {
    const record=await readManifestRecord(scope);
    if (!record) return;
    if (record.kind!==expected.kind || record.anchor!==expected.anchor ||
        record.manifestHash!==expected.manifestHash || record.totalBytes!==expected.totalBytes ||
        record.chunkCount!==expected.chunkCount || !sameSegments(record.segments,expected.segments))
      throw new Error("BACKUP_MANIFEST_RECORD_MISMATCH");
  }
  async function verifyChain(p:Scope,anchor:string) {
    if (typeof anchor!=="string" || !DIGEST.test(anchor)) throw new Error("RESTORE_ANCHOR_MISMATCH");
    const rootName=prefix(p)+"/chain";
    const rootBytes=open(key,rootName,await archive.get(rootName));
    if (sha(rootBytes)!==anchor) throw new Error("RESTORE_ANCHOR_MISMATCH");
    const root=JSON.parse(rootBytes.toString("utf8")) as ChainRoot;
    if (JSON.stringify(checkedScope(root))!==JSON.stringify(checkedScope(p)) ||
        !Array.isArray(root.segments) || root.segments.length<1 || root.segments.length>MAX_SEGMENTS)
      throw new Error("BACKUP_MANIFEST_INVALID");
    const allEntries: BackupEntry[]=[];
    for (let i=0;i<root.segments.length;i+=1) {
      const seg=root.segments[i]!;
      const name=`${prefix(p)}/segments/${i}/manifest`;
      const bytes=open(key,name,await archive.get(name));
      if (seg.index!==i || sha(bytes)!==seg.capsuleSha256) throw new Error("BACKUP_MANIFEST_INVALID");
      const capsule=JSON.parse(bytes.toString("utf8")) as Capsule;
      if (JSON.stringify(checkedScope(capsule))!==JSON.stringify(checkedScope(p)) ||
          !Array.isArray(capsule.entries) || !capsule.entries.length || capsule.entries.length>MAX_CHUNKS ||
          manifestHash(capsule.entries)!==capsule.manifestHash || capsule.manifestHash!==seg.manifestHash)
        throw new Error("BACKUP_MANIFEST_INVALID");
      let segBytes=0;
      for (const e of capsule.entries) {
        if (!STORES.includes(e.store) || !ID.test(e.ref) || !Number.isSafeInteger(e.bytes) || e.bytes<0 || e.bytes>MAX_CHUNK || e.capturedAt!==p.cutoffMs)
          throw new Error("BACKUP_ENTRY_INVALID");
        const data=open(key,path(p,e.store,e.ref),await archive.get(path(p,e.store,e.ref)));
        if (data.length!==e.bytes || sha(data)!==e.hash) throw new Error("BACKUP_ENTRY_INVALID");
        allEntries.push(e);
        segBytes+=e.bytes;
      }
      if (segBytes>MAX_TOTAL || segBytes!==seg.totalBytes || capsule.entries.length!==seg.chunkCount)
        throw new Error("BACKUP_MANIFEST_INVALID");
    }
    const {manifest,problems}=buildBackupManifest(p.snapshotId,p.cutoffMs,allEntries);
    if (problems.length || manifest.manifestHash!==root.manifestHash ||
        manifest.totalBytes!==root.totalBytes || allEntries.length!==root.chunkCount)
      throw new Error("BACKUP_MANIFEST_INVALID");
    await assertManifestRecord(p,{kind:"CHAIN",anchor:anchor,manifestHash:root.manifestHash,
      totalBytes:root.totalBytes,chunkCount:root.chunkCount,segments:root.segments});
    return { root, allEntries };
  }

  return {
    async inspectChain(input:Scope,anchor:string) {
      const scope=checkedScope(input);
      const {root}=await verifyChain(scope,anchor);
      return { ...scope, chainSha256:anchor, totalBytes:root.totalBytes,
        chunkCount:root.chunkCount, segmentCount:root.segments.length,
        manifestHash:root.manifestHash };
    },
    /** Local, read-only integrity evidence; no target, permit, journal replay or external call. */
    async inspect(input:Scope,anchor:string) {
      const scope=checkedScope(input);
      const {manifest}=await verifyArchive(scope,anchor);
      await assertManifestRecord(scope,{kind:"SINGLE",anchor,manifestHash:manifest.manifestHash,
        totalBytes:manifest.totalBytes,chunkCount:manifest.entries.length,segments:[]});
      return {status:"ARCHIVE_VERIFIED" as const, snapshotId:scope.snapshotId,
        capsuleSha256:anchor, totalBytes:manifest.totalBytes, chunkCount:manifest.entries.length,
        dispatchEnabled:false as const};
    },
    /**
     * Manifest-only read: fetches ONLY the separate manifest record —
     * never a chunk, a segment manifest or the chain root — and returns
     * the backup's index after structural revalidation. A backup with
     * no record (captured before the separation) is reported as
     * BACKUP_MANIFEST_RECORD_MISSING, never invented.
     */
    async inspectManifest(input:Scope) {
      const scope=checkedScope(input);
      const record=await readManifestRecord(scope);
      if (!record) throw new Error("BACKUP_MANIFEST_RECORD_MISSING");
      return {status:"MANIFEST_RECORDED" as const, kind:record.kind, snapshotId:scope.snapshotId,
        anchor:record.anchor, manifestHash:record.manifestHash, totalBytes:record.totalBytes,
        chunkCount:record.chunkCount, segmentCount:record.segments.length,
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
      const capsuleSha256=sha(bytes);
      // The separate manifest record is written last: a capture that
      // dies before this point leaves a legacy-shaped backup (sealed
      // manifest only), never an index pointing at nothing.
      await writeManifestRecord({...scope,kind:"SINGLE",anchor:capsuleSha256,
        manifestHash:manifest.manifestHash,totalBytes:total,chunkCount:entries.length,
        entries,segments:[]});
      return {capsuleSha256,totalBytes:total,chunkCount:entries.length};
    },
    async restore(plan: Plan, permit: RestorePermit, target: IsolatedRestoreTarget, clock = Date.now) {
      const p=Object.freeze({...plan,...checkedScope(plan)});
      const planSha256=restorePlanDigest(p);
      if (p.expiresMs<=clock()) throw new Error("RESTORE_PLAN_EXPIRED");
      const {validated,manifest}=await verifyArchive(p,p.capsuleSha256);
      await assertManifestRecord(p,{kind:"SINGLE",anchor:p.capsuleSha256,manifestHash:manifest.manifestHash,
        totalBytes:manifest.totalBytes,chunkCount:manifest.entries.length,segments:[]});
      const stage=await target.beginEmptyQuarantine(p);
      if (!stage) throw new Error("TARGET_NOT_EMPTY_OR_ISOLATED");
      let reconciliation: ReconciliationReport;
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
        reconciliation=await reconcileStaged(stage,manifest.entries,validated);
        await stage.commitQuarantined();
      } catch (error) {
        await stage.abort();
        throw error;
      }
      return {status:"RESTORED_IN_QUARANTINE" as const, planSha256, dispatchEnabled:false as const, reconciliation};
    },
    /**
     * Chained capture for snapshots past the single-capsule ceiling
     * (AION-005). Chunks are written under the same per-slice paths as
     * `capture`; every time the running segment would exceed the
     * per-capsule limits it is sealed as its own capsule manifest under
     * `segments/<index>/manifest`. Store completeness is judged over the
     * UNION of all segments, and the sealed root manifest — written
     * last — is the only anchor: an interrupted capture leaves orphans
     * that no restore can mistake for a backup.
     */
    async captureChain(input: Scope, source: ApprovedSnapshotSource) {
      const scope=checkedScope(input);
      const allEntries: BackupEntry[]=[];
      const seen=new Set<string>();
      const segments: ChainSegment[]=[];
      let segmentEntries: BackupEntry[]=[];
      let segmentBytes=0;
      const sealSegment=async () => {
        if (!segmentEntries.length) return;
        if (segments.length>=MAX_SEGMENTS) throw new Error("BACKUP_CHAIN_LIMIT");
        const seg: Capsule={...scope,entries:segmentEntries,manifestHash:manifestHash(segmentEntries)};
        const bytes=Buffer.from(JSON.stringify(seg));
        const name=`${prefix(scope)}/segments/${segments.length}/manifest`;
        await archive.create(name,seal(key,name,bytes));
        segments.push({index:segments.length,capsuleSha256:sha(bytes),manifestHash:seg.manifestHash,
          totalBytes:segmentBytes,chunkCount:segmentEntries.length});
        segmentEntries=[];
        segmentBytes=0;
      };
      for await (const chunk of source.readApproved(Object.freeze({...scope}))) {
        if (!validRef(chunk) || !(chunk.bytes instanceof Uint8Array) || chunk.bytes.byteLength>MAX_CHUNK)
          throw new Error("BACKUP_CHUNK_LIMIT");
        const name=path(scope,chunk.store,chunk.ref);
        if (seen.has(name)) throw new Error("DUPLICATE_BACKUP_CHUNK");
        if (segmentEntries.length>=MAX_CHUNKS || segmentBytes+chunk.bytes.byteLength>MAX_TOTAL)
          await sealSegment();
        seen.add(name);
        const bytes=Buffer.from(chunk.bytes);
        const entry: BackupEntry={store:chunk.store,ref:chunk.ref,hash:sha(bytes),bytes:bytes.length,capturedAt:scope.cutoffMs};
        segmentEntries.push(entry);
        segmentBytes+=bytes.length;
        allEntries.push(entry);
        await archive.create(name,seal(key,name,bytes));
      }
      await sealSegment();
      const {manifest,problems}=buildBackupManifest(scope.snapshotId,scope.cutoffMs,allEntries);
      if (problems.length) throw new Error("BACKUP_STORE_MISSING");
      const root: ChainRoot={...scope,segments,manifestHash:manifest.manifestHash,
        totalBytes:manifest.totalBytes,chunkCount:allEntries.length};
      const rootBytes=Buffer.from(JSON.stringify(root));
      const rootName=prefix(scope)+"/chain";
      await archive.create(rootName,seal(key,rootName,rootBytes));
      const chainSha256=sha(rootBytes);
      // Written last, like the root it indexes: an interrupted capture
      // leaves neither anchor nor record (see capture).
      await writeManifestRecord({...scope,kind:"CHAIN",anchor:chainSha256,
        manifestHash:root.manifestHash,totalBytes:root.totalBytes,chunkCount:root.chunkCount,
        entries:[],segments});
      return {chainSha256,totalBytes:manifest.totalBytes,
        chunkCount:allEntries.length,segmentCount:segments.length};
    },
    /**
     * Isolated restore of a chained capsule. Every segment manifest and
     * chunk is re-validated against the sealed root BEFORE the target is
     * reserved; staging then follows the same permit + per-slice digest
     * discipline as `restore`, and a full post-restore reconciliation
     * (per-store counts, bytes and digests against the manifest) must
     * come back clean before the quarantine commit. The result stays
     * quarantined with dispatch disabled — the reconciliation report is
     * the evidence for the human review that owns any resume decision.
     */
    async restoreChain(plan: ChainPlan, permit: RestorePermit, target: IsolatedRestoreTarget, clock = Date.now) {
      const p=Object.freeze({...plan,...checkedScope(plan)});
      const planSha256=restoreChainPlanDigest(p);
      if (p.expiresMs<=clock()) throw new Error("RESTORE_PLAN_EXPIRED");
      const {allEntries}=await verifyChain(p,p.chainSha256);
      const stage=await target.beginEmptyQuarantine(p);
      if (!stage) throw new Error("TARGET_NOT_EMPTY_OR_ISOLATED");
      let reconciliation: ReconciliationReport;
      try {
        const now=clock();
        if (p.expiresMs<=now || !await permit.consume(p.ownerId,planSha256,now))
          throw new Error("RESTORE_PERMIT_UNAVAILABLE");
        for (const store of STORES) {
          for (const entry of allEntries.filter(x=>x.store===store)) {
            const name=path(p,entry.store,entry.ref);
            const bytes=open(key,name,await archive.get(name));
            // Validate again before staging; preflight never retains all plaintext.
            if(bytes.length!==entry.bytes||sha(bytes)!==entry.hash)throw new Error("BACKUP_ENTRY_INVALID");
            await stage.put({store:entry.store,ref:entry.ref,bytes});
            const observed=await stage.read(entry.store,entry.ref);
            if (!observed || sha(observed)!==entry.hash) throw new Error("TARGET_DIGEST_MISMATCH");
          }
        }
        reconciliation=await reconcileStaged(stage,allEntries,allEntries);
        await stage.commitQuarantined();
      } catch (error) {
        await stage.abort();
        throw error;
      }
      return {status:"RESTORED_IN_QUARANTINE" as const, planSha256, dispatchEnabled:false as const, reconciliation};
    },
  };
}

/**
 * Post-restore reconciliation: a fresh, complete read-back of the
 * staged target compared against the manifest entries. A dirty report
 * aborts the restore — a partially restored target is never committed
 * as if it were whole. The thrown error carries the report so the
 * operator sees exactly which store and ref diverged.
 */
async function reconcileStaged(
  stage: Stage,
  entries: readonly BackupEntry[],
  slices: readonly Pick<Slice,"store"|"ref">[],
): Promise<ReconciliationReport> {
  const observed: { store: BackupStore; ref: string; hash: string; bytes: number }[] = [];
  for (const slice of slices) {
    const data = await stage.read(slice.store, slice.ref);
    if (data) observed.push({ store: slice.store, ref: slice.ref, hash: sha(data), bytes: data.length });
  }
  const report = reconcileRestored(entries, observed);
  if (!report.clean) {
    const error = new Error("RESTORE_RECONCILIATION_FAILED") as Error & {
      reconciliation?: ReconciliationReport;
    };
    error.reconciliation = report;
    throw error;
  }
  return report;
}
