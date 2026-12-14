import { createHash } from "node:crypto";
import type { AuthPool, AuthClient } from "../auth/identity.js";
import { netlifyPrivateObjects, type PrivateObjectStore } from "../storage/private-object-store.js";
import { fileLimit } from "../files/codec.js";
import { sanitizeImage } from "../media/image-sanitize.js";
import { ARTIFACT_EXTENSION, ARTIFACT_MIME, projectArtifactManifest, type ArtifactManifestEntry } from "./manifest.js";

/**
 * First-class persistence for generated images (Bloco 4/7, AION-006).
 *
 * The approved image cycle (quote → owner approval → budget reservation →
 * gateway generation) ended with raw bytes in the private object store
 * keyed by the capability operation, referenced only from tasks.result_ref:
 * the image was not an artifact — absent from the library, unreadable by
 * readPrivate, and undeliverable through deliverArtifact. This module
 * closes that gap at the persistence boundary:
 *
 * - bytes are sanitized (container family proven, dimensions bounded,
 *   metadata carriers stripped) with the same limits the image slot uses;
 * - only png/jpeg persist as artifacts — the manifest has no gif/webp
 *   kinds, so those families fail closed as IMAGE_ARTIFACT_KIND_UNSUPPORTED
 *   instead of being silently relabelled;
 * - the sanitized bytes are stored as the operation's private object and
 *   registered as artifacts + artifact_versions rows under the same
 *   "F07:<kind>:<sha256>" fingerprint discipline as document production,
 *   so readPrivate, the library and Drive delivery treat the image exactly
 *   like any other READY artifact;
 * - persistence is idempotent per operation id: the same bytes return the
 *   existing entry, different bytes under the same id are a CONFLICT.
 */
const hash = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");

export type ImageArtifactInput = Readonly<{
  id: string;
  taskRef: string;
  /** File-name stem; the canonical extension for the detected kind is appended. */
  nameStem: string;
  bytes: Uint8Array;
  projectId?: string|null;
}>;

type ImageStore = Pick<PrivateObjectStore, "put">;

async function transaction<T>(pool: AuthPool, action: (db: AuthClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await action(db);
    await db.query("COMMIT");
    return result;
  } catch (error) { await db.query("ROLLBACK").catch(() => undefined); throw error; }
  finally { db.release(); }
}

async function allowed(db: AuthClient, user: string, task: string, projectId:string|null) {
  const result = await db.query(`SELECT t.id FROM tasks t JOIN users u ON u.id=t.user_id
    WHERE t.user_id=$1 AND t.id=$2 AND t.project_id IS NOT DISTINCT FROM $3::uuid AND u.status='ACTIVE'
      AND (t.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=t.user_id AND p.id=t.project_id AND p.status='ACTIVE'))
      AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
      AND t.status IN ('RUNNING','COMPLETED') FOR SHARE OF t,u`, [user, task,projectId]);
  if (!result.rows.length) throw Error("TASK_UNAVAILABLE");
}

export async function persistImageArtifact(
  pool: AuthPool,
  user: string,
  input: ImageArtifactInput,
  store: ImageStore = netlifyPrivateObjects(fileLimit),
): Promise<ArtifactManifestEntry> {
  const clean = sanitizeImage(input.bytes, { maxPixels: 16_000_000, maxBytes: fileLimit });
  if (clean.family !== "png" && clean.family !== "jpeg") throw Error("IMAGE_ARTIFACT_KIND_UNSUPPORTED");
  const kind = clean.family;
  const bytes = clean.bytes;
  const sha256 = hash(bytes);
  const entry: ArtifactManifestEntry = {
    id: input.id,
    taskRef: input.taskRef,
    name: input.nameStem + ARTIFACT_EXTENSION[kind],
    kind,
    mime: ARTIFACT_MIME[kind],
    sizeBytes: bytes.length,
    sha256,
  };
  if (!projectArtifactManifest({ manifestVersion: 1, artifacts: [entry] }).entries.length) {
    throw Error("INVALID_MANIFEST");
  }
  const fingerprint = "F07:" + kind + ":" + sha256;
  const scope = { userId: user, objectId: input.id, partNo: 1 };
  const projectId=input.projectId??null;
  await transaction(pool,db=>allowed(db,user,input.taskRef,projectId));
  const saved = await store.put(scope, bytes);
  if (saved.sha256 !== sha256) throw Error("OBJECT_INTEGRITY");
  await transaction(pool, async (db) => {
    await allowed(db, user, input.taskRef,projectId);
    await db.query(`INSERT INTO artifacts(id,user_id,task_id,kind,display_name,status,project_id)
      VALUES($1,$2,$3,$4,$5,'STAGING',$6) ON CONFLICT(id) DO NOTHING`,
      [input.id, user, input.taskRef, fingerprint, entry.name,projectId]);
    const { rows: [row] } = await db.query<{ kind: string; status: string }>(
      "SELECT kind,status FROM artifacts WHERE user_id=$1 AND id=$2 AND task_id=$3 AND project_id IS NOT DISTINCT FROM $4::uuid AND display_name=$5 FOR UPDATE", [user, input.id,input.taskRef,projectId,entry.name]);
    if (!row || row.kind !== fingerprint) throw Error("CONFLICT");
    if (row.status === "READY") return;
    const { rows: [existing] } = await db.query<{ id: string }>(
      "SELECT id FROM artifact_versions WHERE user_id=$1 AND artifact_id=$2 AND version_no=1", [user, input.id]);
    let versionId = existing?.id;
    if (!versionId) {
      const { rows: [v] } = await db.query<{ id: string }>(`INSERT INTO artifact_versions
        (user_id,artifact_id,version_no,storage_key,sha256,byte_size,mime_type,status)
        VALUES($1,$2,1,$3,$4,$5,$6,'READY') RETURNING id`,
        [user, input.id, saved.ref, sha256, entry.sizeBytes, entry.mime]);
      versionId = v!.id;
    }
    await db.query("UPDATE artifacts SET current_version_id=$3,status='READY',updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",
      [user, input.id, versionId]);
    await db.query(`INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,'SYSTEM','ARTIFACT_IMAGE_PERSISTED','ARTIFACT',$2,$3::jsonb,clock_timestamp())`,
      [user, input.id, JSON.stringify({ kind, sha256, sizeBytes: entry.sizeBytes, verification: "SNIFF_AND_DIGEST" })]);
  });
  return entry;
}
