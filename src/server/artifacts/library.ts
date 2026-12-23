import { z } from "zod";
import type { AuthPool } from "../auth/identity.js";
import { readPrivate } from "./delivery.js";

/**
 * Per-project artifact library and preview (Fase 07). The library lists
 * only READY artifacts owned by the caller — produced documents (F07) and
 * completed uploads share one table — filtered by project (a project id,
 * or "account" for the account-level library with project_id IS NULL).
 *
 * Preview never fabricates content: text artifacts return a bounded slice
 * with an explicit truncated flag; binary artifacts return metadata only.
 * Nothing here downloads or authorizes bytes — delivery stays with the
 * existing authenticated routes.
 */
export type LibraryEntry = Readonly<{
  id: string;
  name: string;
  kind: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  version: number;
  versionId: string;
  projectId: string | null;
  taskId: string | null;
  source: "produced" | "upload";
  createdAt: string;
}>;

type LibraryRow = {
  id: string; display_name: string; kind: string; mime_type: string;
  byte_size: string; sha256: string; project_id: string | null;
  task_id: string | null; version_no: number; version_id: string; storage_key: string; created_at: Date;
};

const uuid = z.string().uuid();
const MAX_PAGE = 100;

function projectEntry(row: LibraryRow): LibraryEntry {
  const produced = row.kind.startsWith("F07:");
  return Object.freeze({
    id: row.id,
    name: row.display_name,
    kind: produced ? row.kind.split(":")[1] ?? "file" : row.kind.toLowerCase(),
    mime: row.mime_type,
    sizeBytes: Number(row.byte_size),
    sha256: row.sha256,
    version: row.version_no,
    versionId: row.version_id,
    projectId: row.project_id,
    taskId: row.task_id,
    source: produced ? "produced" : "upload",
    createdAt: row.created_at.toISOString(),
  });
}

function encodeCursor(row: LibraryRow): string {
  return Buffer.from(JSON.stringify([row.created_at.toISOString(), row.id]), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): readonly [string, string] {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || !uuid.safeParse(parsed[1]).success) {
      throw Error("bad");
    }
    return [parsed[0], parsed[1] as string];
  } catch {
    throw Error("LIBRARY_CURSOR_INVALID");
  }
}

export async function listArtifacts(
  pool: AuthPool,
  userId: string,
  input: { projectId: string | null; cursor?: string; limit?: number },
): Promise<Readonly<{ entries: readonly LibraryEntry[]; nextCursor: string | null }>> {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) throw Error("LIBRARY_LIMIT_INVALID");
  if (input.projectId !== null && !uuid.safeParse(input.projectId).success) throw Error("LIBRARY_PROJECT_INVALID");
  const after = input.cursor ? decodeCursor(input.cursor) : null;
  const { rows } = await pool.query<LibraryRow>(
    `SELECT a.id, a.display_name, a.kind, a.project_id, a.task_id, a.created_at,
            v.mime_type, v.byte_size, v.sha256, v.id AS version_id, v.version_no, v.storage_key
     FROM artifacts a
     JOIN artifact_versions v ON v.user_id = a.user_id AND v.artifact_id = a.id AND v.id = a.current_version_id
     WHERE a.user_id = $1 AND a.status = 'READY' AND v.status = 'READY'
       AND a.project_id IS NOT DISTINCT FROM $2::uuid
       AND (a.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=a.user_id AND p.id=a.project_id AND p.status='ACTIVE'))
       AND ($3::timestamptz IS NULL OR (a.created_at, a.id) < ($3::timestamptz, $4::uuid))
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT $5`,
    [userId, input.projectId, after?.[0] ?? null, after?.[1] ?? null, limit + 1],
  );
  const page = rows.slice(0, limit);
  return Object.freeze({
    entries: Object.freeze(page.map(projectEntry)),
    nextCursor: rows.length > limit && page.length ? encodeCursor(page[page.length - 1]!) : null,
  });
}

export interface ArtifactTextReader {
  readRange(userId: string, artifactId: string, offset: number, length: number, sourceHash: string, projectId?:string): Promise<Uint8Array>;
}

export type ArtifactPreview = Readonly<{
  entry: LibraryEntry;
  preview:
    | Readonly<{ type: "text"; text: string; truncated: boolean }>
    | Readonly<{ type: "metadata" }>;
}>;

const PREVIEW_CHARS = 2000;

export async function previewArtifact(
  pool: AuthPool,
  userId: string,
  artifactId: string,
  deps: { textReader?: ArtifactTextReader; projectId?:string|null } = {},
): Promise<ArtifactPreview | null> {
  const projectId=deps.projectId??null;
  if (!uuid.safeParse(artifactId).success||(projectId!==null&&!uuid.safeParse(projectId).success)) return null;
  const { rows: [row] } = await pool.query<LibraryRow>(
    `SELECT a.id, a.display_name, a.kind, a.project_id, a.task_id, a.created_at,
            v.mime_type, v.byte_size, v.sha256, v.id AS version_id, v.version_no, v.storage_key
     FROM artifacts a
     JOIN artifact_versions v ON v.user_id = a.user_id AND v.artifact_id = a.id AND v.id = a.current_version_id
     WHERE a.user_id = $1 AND a.id = $2 AND a.status = 'READY' AND v.status = 'READY'
       AND a.project_id IS NOT DISTINCT FROM $3::uuid
       AND (a.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=a.user_id AND p.id=a.project_id AND p.status='ACTIVE'))`,
    [userId, artifactId, projectId],
  );
  if (!row||row.project_id!==projectId) return null;
  const entry = projectEntry(row);
  if (entry.source === "produced") {
    const file = await readPrivate(pool, userId, artifactId, row.project_id);
    if (!file || file.entry.sha256 !== entry.sha256) return null;
    return Object.freeze({
      entry,
      preview: Object.freeze({
        type: "text" as const,
        text: file.text.slice(0, PREVIEW_CHARS),
        truncated: file.text.length > PREVIEW_CHARS,
      }),
    });
  }
  const textLike = row.mime_type.startsWith("text/") || row.mime_type === "application/json";
  if (textLike && deps.textReader && row.storage_key.startsWith("manifest:")&&entry.sizeBytes>0) {
    const bytes = await deps.textReader.readRange(userId, artifactId, 0, Math.min(entry.sizeBytes,PREVIEW_CHARS * 4), row.sha256,projectId??undefined);
    const text = new TextDecoder("utf-8").decode(bytes);
    return Object.freeze({
      entry,
      preview: Object.freeze({
        type: "text" as const,
        text: text.slice(0, PREVIEW_CHARS),
        truncated: entry.sizeBytes > bytes.byteLength || text.length > PREVIEW_CHARS,
      }),
    });
  }
  return Object.freeze({ entry, preview: Object.freeze({ type: "metadata" as const }) });
}
