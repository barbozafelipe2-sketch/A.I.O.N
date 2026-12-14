import type { Config } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { z } from "zod";
import { verifyCsrfToken } from "../../src/server/auth/session.js";
import type { AuthPool } from "../../src/server/auth/identity.js";
import { fail, newRequestId, ok, requireSession, safeHandler } from "../../src/server/http/handler.js";
import {
  createBackupService,
  digestBlobListing,
  digestPostgresTables,
  type ManifestStore,
} from "../../src/server/operations/backup-service.js";
import type { BackupManifest } from "../../src/server/operations/backup-manifest.js";

const base = "/api/v1/operations/backup";

/**
 * Backup automation (Fase 09, ponto 8). POST captures PostgreSQL, the
 * private objects store and the operation journal, builds the manifest
 * and persists it in the `aion-backups-v1` Blobs store — only when the
 * manifest is sound. GET returns the latest manifest; GET ?snapshot=<id>
 * re-captures the live stores and returns the gated restore plan.
 * Executing a restore is deliberately NOT an endpoint here: it needs an
 * isolated target and the owner's explicit authorization
 * (ver docs/phase-09-briefing-restore.md e restore-review.ts).
 *
 * Feature flag: AION_BACKUP_ENABLED=1. Sem o flag ou sem banco de
 * identidade, responde 503/404 — nunca finge um backup em memória.
 */

const OBJECTS_STORE = "aion-private-objects-v1";
const JOURNAL_STORE = "aion-operation-journal-v1";
const BACKUPS_STORE = "aion-backups-v1";

type BlobListItem = { key: string; size?: number; etag?: string };

async function captureBlobStore(name: string, ref: string) {
  const store = getStore({ name, consistency: "strong" });
  const { blobs } = await store.list();
  const digest = digestBlobListing(blobs as BlobListItem[]);
  return { ref, hash: digest.hash, bytes: digest.bytes };
}

async function capturePostgres(pool: AuthPool) {
  const { rows } = await pool.query<{ table: string; size_bytes: string; row_count: string }>(
    `SELECT c.relname AS table,
            pg_total_relation_size(c.oid)::text AS size_bytes,
            c.reltuples::bigint::text AS row_count
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY c.relname`,
    [],
  );
  const digest = digestPostgresTables(
    rows.map((r) => ({
      table: r.table,
      sizeBytes: Number(r.size_bytes),
      rowCount: Number(r.row_count),
    })),
  );
  return { ref: "db/public", hash: digest.hash, bytes: digest.bytes };
}

function manifestStore(ownerId: string): ManifestStore {
  const store = getStore({ name: BACKUPS_STORE, consistency: "strong" });
  const key = (snapshotId: string) => `${ownerId}/${snapshotId}.json`;
  return {
    async put(snapshotId, manifest) {
      await store.setJSON(key(snapshotId), manifest);
      await store.setJSON(`${ownerId}/latest.json`, manifest);
    },
    async get(snapshotId) {
      return (await store.get(key(snapshotId), { type: "json" })) as BackupManifest | null;
    },
    async latest() {
      return (await store.get(`${ownerId}/latest.json`, { type: "json" })) as BackupManifest | null;
    },
  };
}

const planQuery = z.object({ snapshot: z.string().min(1).max(96) }).strict();

export function createOperationsBackupHttp({ authenticate = requireSession } = {}) {
  return safeHandler(base, async (req: Request): Promise<Response> => {
    const requestId = newRequestId();
    const url = new URL(req.url);
    if (url.pathname !== base) return fail(404, "NOT_FOUND", "backup not found", false, requestId);
    if (process.env.AION_BACKUP_ENABLED !== "1") {
      return fail(404, "NOT_FOUND", "backup not found", false, requestId);
    }
    const auth = await authenticate(req, requestId);
    if ("response" in auth) return auth.response;
    const { rt, principal, session } = auth.authed;
    if (!rt.authPool) {
      return fail(503, "BACKUP_STORAGE_UNAVAILABLE", "backup storage unavailable", true, requestId);
    }
    const service = createBackupService(
      {
        postgres: { capture: () => capturePostgres(rt.authPool!) },
        blobs: { capture: () => captureBlobStore(OBJECTS_STORE, "objects/") },
        journal: { capture: () => captureBlobStore(JOURNAL_STORE, "journal/") },
      },
      manifestStore(principal.userId),
    );
    if (req.method === "GET") {
      const snapshot = url.searchParams.get("snapshot");
      if (snapshot === null) {
        if (url.search) return fail(400, "INVALID_QUERY", "backup query unavailable", false, requestId);
        return ok({ manifest: await service.latest() }, requestId);
      }
      const parsed = planQuery.safeParse({ snapshot });
      if (!parsed.success || [...url.searchParams.keys()].some((k) => k !== "snapshot")) {
        return fail(400, "INVALID_QUERY", "backup query unavailable", false, requestId);
      }
      const result = await service.verifyAndPlan(parsed.data.snapshot, 0, Date.now());
      return result
        ? ok(result, requestId)
        : fail(404, "SNAPSHOT_NOT_FOUND", "snapshot not found", false, requestId);
    }
    if (req.method !== "POST") {
      return fail(405, "METHOD_NOT_ALLOWED", "GET or POST required", false, requestId);
    }
    if (
      url.search ||
      req.headers.get("origin") !== url.origin ||
      !rt.config.sessionSecret ||
      !verifyCsrfToken(rt.config.sessionSecret, session.id, req.headers.get("x-csrf-token"))
    ) {
      return fail(403, "CSRF_INVALID", "backup request unavailable", false, requestId);
    }
    const snapshotId = `snap-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}`;
    const outcome = await service.runBackup(snapshotId, Date.now());
    return outcome.stored
      ? ok({ manifest: outcome.manifest, problems: outcome.problems }, requestId)
      : fail(422, "BACKUP_INCOMPLETE", "backup manifest has problems; nothing was stored", false, requestId);
  });
}

export default createOperationsBackupHttp();
export const config: Config = { path: "/api/v1/operations/backup" };
