import {UploadError} from "../storage/uploads.js";
import {readPrivate} from "../artifacts/delivery.js";
import {libraryReadEnabled} from "../artifacts/flags.js";
import type { AuthPool } from "../auth/identity.js";
import { UploadService } from "../storage/uploads.js";

/**
 * Project file recovery (Fase 03): the read-only project artifact
 * link/provenance contract named as the next milestone in
 * `docs/phase-03-chat-isolation.md`.
 *
 * Provenance answers "what is this file, which version is current, and
 * where did it come from" without exposing content or storage keys.
 * Opening a file additionally requires the project to be ACTIVE and goes
 * through the project-scoped manifest verification in `UploadService`,
 * so account files and other projects' files stay unreachable here.
 */
export class ArtifactAccessError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export interface ProjectArtifactLink {
  artifactId: string;
  projectId: string;
  displayName: string;
  kind: string;
  status: string;
  currentVersion: {
    versionNo: number;
    sha256: string;
    byteSize: number;
    mimeType: string;
  } | null;
  uploadId: string | null;
}

interface ArtifactRow {
  id: string; display_name: string; kind: string; status: string;
  version_no: number | null; sha256: string | null;
  byte_size: string | null; mime_type: string | null; upload_id: string | null;
}

async function requireOwnedActiveProject(
  pool: AuthPool, userId: string, projectId: string,
): Promise<void> {
  const { rows: [project] } = await pool.query<{ id: string }>(
    "SELECT id FROM projects WHERE user_id = $1 AND id = $2 AND status = 'ACTIVE'",
    [userId, projectId]);
  if (!project) throw new ArtifactAccessError(404, "PROJECT_NOT_FOUND");
}

export async function readProjectArtifactLink(
  pool: AuthPool,
  userId: string,
  input: { projectId: string; artifactId: string },
): Promise<ProjectArtifactLink> {
  await requireOwnedActiveProject(pool, userId, input.projectId);
  const { rows: [artifact] } = await pool.query<ArtifactRow>(
    `SELECT a.id, a.display_name, a.kind, a.status,
       v.version_no, v.sha256, v.byte_size::text AS byte_size, v.mime_type,
       u.id AS upload_id
     FROM artifacts a
     LEFT JOIN artifact_versions v
       ON v.user_id = a.user_id AND v.artifact_id = a.id AND v.id = a.current_version_id
     LEFT JOIN uploads u
       ON u.user_id = a.user_id AND u.artifact_id = a.id AND u.status = 'READY'
     WHERE a.user_id = $1 AND a.project_id = $2 AND a.id = $3`,
    [userId, input.projectId, input.artifactId]);
  if (!artifact) throw new ArtifactAccessError(404, "ARTIFACT_NOT_FOUND");
  return {
    artifactId: artifact.id,
    projectId: input.projectId,
    displayName: artifact.display_name,
    kind: artifact.kind,
    status: artifact.status,
    currentVersion: artifact.version_no === null ? null : {
      versionNo: artifact.version_no,
      sha256: artifact.sha256!,
      byteSize: Number(artifact.byte_size),
      mimeType: artifact.mime_type!,
    },
    uploadId: artifact.upload_id,
  };
}

/**
 * Reopen a stored text file filed under a project. The project scope is
 * enforced twice: here (owned + ACTIVE project, artifact filed under it)
 * and inside the project-scoped manifest verification of the upload
 * service, which re-checks every part hash before streaming.
 */
export async function openProjectArtifactText(
  pool: AuthPool,
  uploads: UploadService,
  userId: string,
  input: { projectId: string; artifactId: string },
): Promise<{ stream: ReadableStream<Uint8Array>; bytes: number; sha256: string }> {
  const link = await readProjectArtifactLink(pool, userId, input);
  if (link.status !== "READY" || !link.currentVersion) {
    throw new ArtifactAccessError(404, "ARTIFACT_NOT_FOUND");
  }
  return uploads.openProjectText(userId, input.projectId, input.artifactId);
}

export async function openProjectArtifactContent(
  pool:AuthPool,getUploads:()=>UploadService|null,userId:string,input:{projectId:string;artifactId:string},
){
  const link=await readProjectArtifactLink(pool,userId,input);
  if(link.status!=="READY"||!link.currentVersion)throw new ArtifactAccessError(404,"ARTIFACT_NOT_FOUND");
  if(!link.uploadId){
    if(!link.kind.startsWith("F07:")||!libraryReadEnabled())
      throw new ArtifactAccessError(409,"PROJECT_FILE_SOURCE_UNSUPPORTED");
    const file=await readPrivate(pool,userId,input.artifactId,input.projectId);
    if(!file||file.entry.sha256!==link.currentVersion.sha256)
      throw new ArtifactAccessError(404,"ARTIFACT_NOT_FOUND");
    const bytes=Uint8Array.from(file.bytes);
    const stream=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(bytes);controller.close();}});
    return {stream,mime:file.entry.mime,extension:"."+file.entry.kind};
  }
  const uploads=getUploads();
  if(!uploads)throw new ArtifactAccessError(503,"PRIVATE_STORAGE_PENDING");
  try{
    try{
      const file=await uploads.openAttachment(userId,input.artifactId,input.projectId);
      const known:Record<string,string>={"application/pdf":".pdf","application/zip":".zip","image/png":".png","image/jpeg":".jpg","audio/mpeg":".mp3","video/mp4":".mp4"};
      return {...file,extension:Object.hasOwn(known,file.mime)?known[file.mime]:".bin"};
    }catch(e){
      if(!(e instanceof UploadError)||e.status!==404)throw e;
      const file=await uploads.openProjectText(userId,input.projectId,input.artifactId);
      return {...file,mime:"text/plain; charset=utf-8",extension:".txt"};
    }
  }catch(e){
    if(e instanceof UploadError&&e.status===404)throw new ArtifactAccessError(404,"ARTIFACT_NOT_FOUND");
    throw e;
  }
}
