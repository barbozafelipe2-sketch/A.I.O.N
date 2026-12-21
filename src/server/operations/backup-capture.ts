import { createHash } from "node:crypto";
import { getStore } from "@netlify/blobs";
import type { AuthPool } from "../auth/identity.js";
import { BlobJournal } from "../journal/blob-journal.js";
import { MAX_POSTGRES_INVENTORY_TABLES } from "./backup-manifest.js";
import { digestBlobListing, digestPostgresTables, type CapturePort } from "./backup-service.js";

/**
 * Real capture ports for the backup service (Fase 09). Until this module
 * existed, `createBackupService` was only ever exercised with test fakes:
 * nothing on the hosted path could produce a manifest. Each port reads
 * one live store and returns the canonical digest the manifest contract
 * binds — the same digests `restore-verification.ts` later re-measures
 * on an isolated target.
 *
 * Captures are metadata-level by design (per-table facts, blob listing,
 * journal entry hashes). Byte-level capture of owner data lives in the
 * DR capsule (`private-backup-capsule.ts` / `scripts/private-recovery.mjs`);
 * this snapshot proves store state and drift, it is not a data export.
 */

export const POSTGRES_REF = "postgres:public";
export const BLOBS_REF = "blobs:aion-private-objects-v1";
export const JOURNAL_REF = "journal:aion-operation-journal-v1";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Per-table facts from the live catalog: total relation size and the
 * planner's row estimate (clamped at 0 before the first ANALYZE). */
export function postgresCapturePort(pool: Pick<AuthPool, "query">): CapturePort {
  return {
    async capture() {
      const { rows } = await pool.query<{ table: string; size_bytes: string | number; row_count: string | number }>(
        `SELECT c.relname AS table,
                pg_total_relation_size(c.oid) AS size_bytes,
                GREATEST(c.reltuples, 0)::bigint AS row_count
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind = 'r' AND n.nspname = 'public'
          ORDER BY c.relname LIMIT $1`,
        [MAX_POSTGRES_INVENTORY_TABLES+1],
      );
      if(rows.length>MAX_POSTGRES_INVENTORY_TABLES)throw Error("BACKUP_POSTGRES_INVENTORY_LIMIT");
      const facts = rows.map((r) => ({
        table: r.table,
        sizeBytes: Number(r.size_bytes),
        rowCount: Number(r.row_count),
      }));
      if (facts.some((f) => !Number.isSafeInteger(f.sizeBytes) || !Number.isSafeInteger(f.rowCount))) {
        throw Error("BACKUP_POSTGRES_CAPTURE_INVALID");
      }
      return { ref: POSTGRES_REF, ...digestPostgresTables(facts), tables:facts };
    },
  };
}

export interface BlobListingEntry {
  key: string;
  size?: number;
  etag?: string;
}
export type BlobLister = (prefix: string) => Promise<readonly BlobListingEntry[]>;

/** Blob inventory capture over an injected listing function. The digest
 * binds the exact [key, size, etag] set; a store that cannot list fails
 * the capture instead of inventing an empty inventory. */
export function blobsCapturePort(list: BlobLister, prefix = "v1/"): CapturePort {
  return {
    async capture() {
      const blobs = await list(prefix);
      return { ref: BLOBS_REF, ...digestBlobListing(blobs) };
    },
  };
}

export interface JournalEntryLike {
  eventKey: string;
  hash: string;
  recordedAt: number;
}
export interface JournalLister {
  listSince(sinceMs: number): Promise<readonly JournalEntryLike[]>;
}

/** Journal capture: canonical digest over every entry's identity and
 * content hash. `listSince` verifies each entry's integrity hash while
 * reading, so a tampered journal fails the capture — and therefore the
 * snapshot — instead of being recorded as sound. */
export function journalCapturePort(journal: JournalLister): CapturePort {
  return {
    async capture() {
      const entries = await journal.listSince(0);
      const rows = entries
        .map((e) => [e.eventKey, e.hash, e.recordedAt] as const)
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      const canonical = JSON.stringify(rows);
      return { ref: JOURNAL_REF, hash: sha256(canonical), bytes: Buffer.byteLength(canonical, "utf8") };
    },
  };
}

/** Hosted composition of the three ports. Creating the Blobs store is
 * deferred to call time: composition alone never touches the network. */
export function composeHostedCapturePorts(pool: Pick<AuthPool, "query">) {
  return {
    postgres: postgresCapturePort(pool),
    blobs: blobsCapturePort(async (prefix) => {
      const store = getStore({ name: "aion-private-objects-v1", consistency: "strong" });
      const rows:BlobListingEntry[]=[];
      for await (const {blobs} of store.list({prefix,paginate:true})){
        for(const item of blobs)rows.push({key:item.key,etag:item.etag});
      }
      return rows;
    }),
    journal: journalCapturePort({async listSince(since){
      const store=getStore({name:"aion-operation-journal-v1",consistency:"strong"});
      const journal=new BlobJournal({get:(key,opts)=>store.get(key,opts),set:(key,value,opts)=>store.set(key,value,opts),async list(){
        const blobs:{key:string}[]=[];
        for await(const page of store.list({paginate:true}))for(const item of page.blobs){
          if(blobs.length>=100_000)throw Error("BACKUP_JOURNAL_INVENTORY_LIMIT");
          blobs.push({key:item.key});
        }
        if(new Set(blobs.map(item=>item.key)).size!==blobs.length)throw Error("BACKUP_JOURNAL_INVENTORY_DUPLICATE");
        return {blobs};
      }});
      return journal.listSince(since);
    }}),
  };
}
