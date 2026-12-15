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
  set(key: string, value: string): Promise<void>;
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

export class BlobsManifestStore implements ManifestStore, SnapshotCatalog {
  constructor(private readonly driver: ManifestTextDriver) {}

  async put(snapshotId: string, manifest: BackupManifest): Promise<void> {
    if (manifest.snapshotId !== snapshotId) throw Error("BACKUP_MANIFEST_ID_MISMATCH");
    await this.driver.set(fileKey(snapshotId), JSON.stringify(verifyManifest(manifest, snapshotId)));
    await this.driver.set(LATEST_KEY, snapshotId);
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
    const id = await this.driver.get(LATEST_KEY);
    if (!id) return null;
    return this.get(id);
  }

  async listSnapshots(): Promise<{ snapshotId: string; createdAt: number }[]> {
    const keys = await this.driver.list(PREFIX);
    const out: { snapshotId: string; createdAt: number }[] = [];
    for (const key of keys) {
      if (!key.endsWith(".json")) continue;
      const snapshotId = key.slice(PREFIX.length, -".json".length);
      const manifest = await this.get(snapshotId);
      if (manifest) out.push({ snapshotId, createdAt: manifest.createdAt });
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || (a.snapshotId < b.snapshotId ? -1 : 1));
  }

  async remove(snapshotId: string): Promise<void> {
    await this.driver.delete(fileKey(snapshotId));
    if ((await this.driver.get(LATEST_KEY)) === snapshotId) {
      const remaining = await this.listSnapshots();
      const newest = remaining[remaining.length - 1];
      if (newest) await this.driver.set(LATEST_KEY, newest.snapshotId);
      else await this.driver.delete(LATEST_KEY);
    }
  }
}

/** Hosted composition over the dedicated manifests store. */
export function netlifyManifestStore(): BlobsManifestStore {
  const store = getStore({ name: "aion-backup-manifests-v1", consistency: "strong" });
  return new BlobsManifestStore({
    get: async (key) => store.get(key, { type: "text", consistency: "strong" }),
    set: async (key, value) => {
      await store.set(key, value);
    },
    delete: async (key) => {
      await store.delete(key);
    },
    list: async (prefix) => {
      const keys:string[]=[];
      for await (const {blobs} of store.list({prefix,paginate:true})){
        for(const item of blobs)keys.push(item.key);
      }
      return keys;
    },
  });
}
