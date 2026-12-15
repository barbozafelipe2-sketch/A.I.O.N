import {z} from "zod";
import type {AuthPool} from "../auth/identity.js";

const uuid=z.string().uuid();
const lookup=z.object({projectId:uuid,artifactId:uuid}).strict();
type Metadata={
  artifactId:string;
  kind:string;
  displayName:string;
  version:number;
  versionId:string;
  sha256:string;
  mimeType:string;
};

/** Internal metadata only. A shared owner is not evidence of project membership. */
export async function readProjectArtifactMetadata(pool:AuthPool,ownerId:string,raw:unknown){
  const owner=uuid.parse(ownerId),{projectId,artifactId}=lookup.parse(raw);
  const {rows:[metadata]}=await pool.query<Metadata>(`
    SELECT a.id AS "artifactId",a.kind,a.display_name AS "displayName",
      av.version_no AS version,av.id AS "versionId",av.sha256,av.mime_type AS "mimeType"
    FROM projects p
    JOIN users u ON u.id=p.user_id AND u.status='ACTIVE'
    JOIN artifacts a ON a.user_id=p.user_id AND a.project_id=p.id AND a.status='READY'
    JOIN artifact_versions av ON av.user_id=a.user_id AND av.artifact_id=a.id
      AND av.id=a.current_version_id AND av.status='READY'
    WHERE p.user_id=$1 AND p.id=$2 AND p.status='ACTIVE' AND a.id=$3
  `,[owner,projectId,artifactId]);
  return metadata??null;
}
