import type { AuthPool } from "../auth/identity.js";
import { PrivateObjectStore, privateObjectKey } from "./private-object-store.js";

/**
 * Orphan collection for uploads (Fase 07): an upload that expires while
 * STAGING/VERIFYING — or is CANCELLED — keeps its blob parts and keeps
 * reserving owner quota forever. This cleanup is the verified physical
 * counterpart the quota accounting in UploadService.create points to:
 *
 * 1. candidates are uploads past expiry in STAGING/VERIFYING, plus
 *    CANCELLED uploads (their parts are unreachable by design);
 * 2. every stored part blob is deleted through PrivateObjectStore.remove,
 *    which confirms the object is gone before anything is marked;
 * 3. only then are the part rows deleted and the upload transitioned to
 *    EXPIRED — the one status UploadService excludes from the quota sum —
 *    with the artifact marked DELETED. Bytes are reported as released
 *    from the deleted part rows, never from the declared expectation.
 *
 * A failure mid-upload aborts that upload only: its rows stay untouched,
 * so a later run retries it. READY and QUARANTINED uploads are never
 * candidates — READY is live content and QUARANTINED is evidence.
 */
export type OrphanCandidate = Readonly<{
  uploadId: string;
  userId: string;
  artifactId: string;
  previousStatus: string;
  parts: readonly Readonly<{ partNo: number; byteSize: number; sha256: string; storageKey: string }>[];
}>;

export interface OrphanCleanupStore {
  listCandidates(limit: number): Promise<readonly OrphanCandidate[]>;
  /** Delete part rows and mark the upload EXPIRED + artifact DELETED, atomically. */
  markCleaned(candidate: OrphanCandidate): Promise<void>;
}

export type OrphanCleanupResult = Readonly<{
  uploadsCleaned: number;
  partsDeleted: number;
  bytesReleased: number;
  failures: readonly Readonly<{ uploadId: string; code: string }>[];
}>;

export async function runOrphanCleanup(
  store: OrphanCleanupStore,
  objects: PrivateObjectStore,
  options: { limit?: number } = {},
): Promise<OrphanCleanupResult> {
  const limit = options.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw Error("CLEANUP_LIMIT_INVALID");
  const candidates = await store.listCandidates(limit);
  let uploadsCleaned = 0;
  let partsDeleted = 0;
  let bytesReleased = 0;
  const failures: { uploadId: string; code: string }[] = [];
  for (const candidate of candidates) {
    try {
      for (const part of candidate.parts) {
        // Pending parts were reserved in SQL but never written to storage.
        if (part.storageKey.startsWith("pending:")) continue;
        const expected = privateObjectKey(
          { userId: candidate.userId, objectId: candidate.uploadId, partNo: part.partNo },
          part.sha256,
        );
        if (part.storageKey !== expected) throw Error("PART_SCOPE_MISMATCH");
        await objects.remove(
          { userId: candidate.userId, objectId: candidate.uploadId, partNo: part.partNo },
          part.sha256,
        );
        partsDeleted += 1;
        bytesReleased += part.byteSize;
      }
      await store.markCleaned(candidate);
      uploadsCleaned += 1;
    } catch (error) {
      failures.push({
        uploadId: candidate.uploadId,
        code: error instanceof Error ? error.message : "CLEANUP_FAILED",
      });
    }
  }
  return Object.freeze({ uploadsCleaned, partsDeleted, bytesReleased, failures: Object.freeze(failures) });
}

type CandidateRow = {
  id: string; user_id: string; artifact_id: string; status: string;
  part_no: number | null; byte_size: string | null; sha256: string | null; storage_key: string | null;
};

export function createPostgresOrphanCleanup(pool: AuthPool): OrphanCleanupStore {
  return {
    async listCandidates(limit) {
      const { rows } = await pool.query<CandidateRow>(
        `SELECT u.id, u.user_id, u.artifact_id, u.status,
                p.part_no, p.byte_size, p.sha256, p.storage_key
         FROM uploads u
         LEFT JOIN upload_parts p ON p.user_id = u.user_id AND p.upload_id = u.id
         WHERE (u.expires_at <= clock_timestamp() AND u.status IN ('STAGING','VERIFYING'))
            OR u.status = 'CANCELLED'
         ORDER BY u.expires_at, u.id, p.part_no
         LIMIT $1`,
        [limit * 64],
      );
      const byUpload = new Map<string, OrphanCandidate & { parts: { partNo: number; byteSize: number; sha256: string; storageKey: string }[] }>();
      for (const row of rows) {
        let candidate = byUpload.get(row.id);
        if (!candidate) {
          if (byUpload.size >= limit) continue;
          candidate = {
            uploadId: row.id, userId: row.user_id, artifactId: row.artifact_id,
            previousStatus: row.status, parts: [],
          };
          byUpload.set(row.id, candidate);
        }
        if (row.part_no !== null && row.sha256 && row.storage_key) {
          candidate.parts.push({
            partNo: row.part_no, byteSize: Number(row.byte_size), sha256: row.sha256, storageKey: row.storage_key,
          });
        }
      }
      return [...byUpload.values()];
    },
    async markCleaned(candidate) {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await db.query(
          "DELETE FROM upload_parts WHERE user_id=$1 AND upload_id=$2",
          [candidate.userId, candidate.uploadId],
        );
        const { rows } = await db.query(
          `UPDATE uploads SET status='EXPIRED',
             failure_reason=$3, updated_at=clock_timestamp()
           WHERE user_id=$1 AND id=$2 AND status=$4 RETURNING id`,
          [candidate.userId, candidate.uploadId,
           candidate.previousStatus === "CANCELLED" ? "ORPHAN_CLEANED_AFTER_CANCEL" : "ORPHAN_CLEANED_EXPIRED",
           candidate.previousStatus],
        );
        if (rows.length !== 1) throw Error("CLEANUP_SCOPE_CHANGED");
        await db.query(
          "UPDATE artifacts SET status='DELETED', version=version+1, updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",
          [candidate.userId, candidate.artifactId],
        );
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        db.release();
      }
    },
  };
}
