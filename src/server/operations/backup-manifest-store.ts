import { getStore } from "@netlify/blobs";
import { z } from "zod";
import { MAX_POSTGRES_INVENTORY_TABLES, buildBackupManifest, type BackupManifest } from "./backup-manifest.js";
import type { ManifestStore } from "./backup-service.js";

/**
 * Durable manifest store (Fase 09). The backup service's `ManifestStore`
 * port had only an in-memory test double; this is the hosted
 * implementation: manifests are small JSON documents in a dedicated
 * private Blobs store, plus a `latest` pointer. It also exposes the
 * catalog surface the retention policy needs (`listSnapshots`/`remove`)
 * — deliberately NOT part of the `ManifestStore` port, so retention can
 * never be invoked by code that only knows how to read and write
 * manifests.
 *
 * Stored bytes are never trusted: every read re-validates the manifest
 * shape and the snapshot id it was addressed by, and a mismatch throws
 * `BACKUP_MANIFEST_STORE_CORRUPT` instead of returning a forged "latest".
 */

const entry = z
  .object({
    store: z.enum(["POSTGRES", "BLOBS", "JOURNAL"]),
    ref: z.string().min(1).max(300),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().nonnegative(),
    capturedAt: z.number().int().nonnegative(),
    tables:z.array(z.object({table:z.string().min(1).max(128),sizeBytes:z.number().int().nonnegative(),
      rowCount:z.number().int().nonnegative()}).strict()).max(MAX_POSTGRES_INVENTORY_TABLES).optional(),
  })
  .strict();
const manifestSchema = z
  .object({
    snapshotId: z.string().min(1).max(200),
    createdAt: z.number().int().nonnegative(),
    entries: z.array(entry).max(64),
    totalBytes: z.number().int().nonnegative(),
    manifestHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

function verifyManifest(value: unknown, snapshotId: string): BackupManifest {
  const parsed = manifestSchema.parse(value);
  const { manifest: expected, problems } = buildBackupManifest(parsed.snapshotId, parsed.createdAt, parsed.entries);
  // The hosted inventory uses the same capture timestamp for each store.
  // Bind the retention/throttle clock to those digest-covered timestamps.
  if (parsed.snapshotId !== snapshotId || problems.length > 0 ||
    !Number.isSafeInteger(parsed.createdAt) ||
    parsed.entries.some((entry) => entry.capturedAt !== parsed.createdAt) ||
    !Number.isSafeInteger(parsed.totalBytes) || parsed.totalBytes !== expected.totalBytes ||
    parsed.manifestHash !== expected.manifestHash) {
    throw Error("BACKUP_MANIFEST_STORE_CORRUPT");
  }
  return parsed;
}

export interface ManifestTextDriver {
  get(key: string): Promise<string | null>;
  versioned(key:string):Promise<{value:string;etag:string}|null>;
  compareAndSet(key:string,value:string,expectedEtag:string|null):Promise<boolean>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export interface SnapshotCatalog {
  listSnapshots(): Promise<{ snapshotId: string; createdAt: number }[]>;
  remove(snapshotId: string): Promise<void>;
}

const PREFIX = "manifests/";
const LATEST_KEY = PREFIX + "latest";
const fileKey = (snapshotId: string) => PREFIX + snapshotId + ".json";
const compare = (a:{snapshotId:string;createdAt:number},b:{snapshotId:string;createdAt:number}) =>
  a.createdAt-b.createdAt||(a.snapshotId<b.snapshotId?-1:a.snapshotId>b.snapshotId?1:0);
const pointerAttempts=8;
const maxCatalogManifests=4096;

export class BlobsManifestStore implements ManifestStore, SnapshotCatalog {
  constructor(private readonly driver: ManifestTextDriver) {}

  async put(snapshotId: string, manifest: BackupManifest): Promise<void> {
    if (manifest.snapshotId !== snapshotId) throw Error("BACKUP_MANIFEST_ID_MISMATCH");
    const candidate=verifyManifest(manifest,snapshotId);
    const key=fileKey(snapshotId);
    const bytes=JSON.stringify(candidate);
    if(!await this.driver.compareAndSet(key,bytes,null)){
      const current=await this.get(snapshotId);
      // A capture id is immutable, including its chronology.
      if(!current||JSON.stringify(current)!==bytes)throw Error("BACKUP_MANIFEST_ID_CONFLICT");
    }
    await this.advanceLatest(candidate);
  }

  private async advanceLatest(candidate:BackupManifest):Promise<void>{
    for(let attempt=0;attempt<pointerAttempts;attempt++){
      const pointer=await this.driver.versioned(LATEST_KEY);
      if(pointer){
        const current=await this.get(pointer.value);
        if(!current){
          if((await this.driver.versioned(LATEST_KEY))?.etag!==pointer.etag)continue;
          throw Error("BACKUP_LATEST_POINTER_DANGLING");
        }
        if(compare(candidate,current)<=0)return;
      }
      if(await this.driver.compareAndSet(LATEST_KEY,candidate.snapshotId,pointer?.etag??null))return;
    }
    throw Error("BACKUP_LATEST_POINTER_CONTENTION");
  }

  async get(snapshotId: string): Promise<BackupManifest | null> {
    const raw = await this.driver.get(fileKey(snapshotId));
    if (raw === null) return null;
    let parsed: BackupManifest;
    try {
      parsed = verifyManifest(JSON.parse(raw), snapshotId);
    } catch {
      throw Error("BACKUP_MANIFEST_STORE_CORRUPT");
    }
    return parsed;
  }

  async latest(): Promise<BackupManifest | null> {
    for(let attempt=0;attempt<pointerAttempts;attempt++){
      const pointer=await this.driver.versioned(LATEST_KEY);
      if(!pointer)return null;
      const found=await this.get(pointer.value);
      if(found)return found;
      // An advancing pointer may permit the old object to be removed
      // between our two reads. Retry only on a proven pointer change.
      if((await this.driver.versioned(LATEST_KEY))?.etag===pointer.etag)
        throw Error("BACKUP_LATEST_POINTER_DANGLING");
    }
    throw Error("BACKUP_LATEST_POINTER_CONTENTION");
  }

  /** Repair a crash between immutable manifest creation and pointer CAS.
   * Called only when a capture would otherwise be due. A dangling or corrupt
   * pointer fails closed; retention is not allowed to conceal missing data. */
  async repairLatest():Promise<BackupManifest|null>{
    const current=await this.latest();
    const catalog=await this.listSnapshots();
    const top=catalog.at(-1);
    if(!top||current&&compare(top,current)<=0)return current;
    const candidate=await this.get(top.snapshotId);
    if(!candidate){
      // An independently advanced pointer may already have retired it.
      const latest=await this.latest();
      if(latest&&compare(latest,top)>0)return latest;
      throw Error("BACKUP_MANIFEST_DISAPPEARED");
    }
    await this.advanceLatest(candidate);
    return this.latest();
  }

  async listSnapshots(): Promise<{ snapshotId: string; createdAt: number }[]> {
    const keys = await this.driver.list(PREFIX);
    if(keys.length>maxCatalogManifests+1||new Set(keys).size!==keys.length)
      throw Error("BACKUP_CATALOG_LIMIT_OR_DUPLICATE");
    const out: { snapshotId: string; createdAt: number }[] = [];
    for (const key of keys) {
      if (!key.endsWith(".json")) continue;
      const snapshotId = key.slice(PREFIX.length, -".json".length);
      const manifest = await this.get(snapshotId);
      if (manifest) out.push({ snapshotId, createdAt: manifest.createdAt });
    }
    return out.sort(compare);
  }

  async remove(snapshotId: string): Promise<void> {
    const latest=await this.latest();
    const candidate=await this.get(snapshotId);
    if(!candidate)return;
    // latest is monotonic. Only deleting strictly older snapshots means a
    // concurrent retention run can never delete a future pointer target.
    if(!latest||compare(candidate,latest)>=0)throw Error("BACKUP_RETENTION_PROTECTED");
    await this.driver.delete(fileKey(snapshotId));
  }
}

/** Hosted composition over the dedicated manifests store. */
export function netlifyManifestStore(): BlobsManifestStore {
  const store = getStore({ name: "aion-backup-manifests-v1", consistency: "strong" });
  return new BlobsManifestStore({
    get: async (key) => store.get(key, { type: "text", consistency: "strong" }),
    versioned: async key=>{
      const entry=await store.getWithMetadata(key,{type:"text",consistency:"strong"});
      if(!entry)return null;
      if(!entry.etag||typeof entry.data!=="string")throw Error("BACKUP_LATEST_POINTER_CORRUPT");
      return {value:entry.data,etag:entry.etag};
    },
    compareAndSet: async (key,value,etag)=>(await store.set(key,value,
      etag===null?{onlyIfNew:true}:{onlyIfMatch:etag})).modified,
    delete: async (key) => {
      await store.delete(key);
    },
    list: async (prefix) => {
      const keys:string[]=[];
      for await (const {blobs} of store.list({prefix,paginate:true})){
        for(const item of blobs){
          if(keys.length>=maxCatalogManifests+1)throw Error("BACKUP_CATALOG_LIMIT_OR_DUPLICATE");
          keys.push(item.key);
        }
      }
      return keys;
    },
  });
}
