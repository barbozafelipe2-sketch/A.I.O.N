import {createHash} from "node:crypto";
import {z} from "zod";
import type {AuthPool} from "../auth/identity.js";
import {readPrivate} from "../artifacts/delivery.js";
import {UploadError,type UploadService} from "../storage/uploads.js";

export const privateAttachmentQuery=z.object({scope:z.literal("account"),collection:z.literal("attachment"),
  artifactId:z.string().uuid(),versionId:z.string().uuid()}).strict();
const maxBytes=4*1024*1024;
type Meta={project_id:string|null;kind:string;sha256:string;bytes:string;mime_type:string};
export async function exportPrivateAttachment(pool:AuthPool,uploads:UploadService|null,userId:string,
  input:z.infer<typeof privateAttachmentQuery>){
  const select=()=>pool.query<Meta>(`SELECT a.project_id,a.kind,v.sha256,v.byte_size::text AS bytes,v.mime_type
    FROM artifacts a JOIN artifact_versions v ON v.user_id=a.user_id AND v.artifact_id=a.id AND v.id=a.current_version_id
    WHERE a.user_id=$1 AND a.id=$2 AND v.id=$3 AND a.status='READY' AND v.status='READY'
      AND (a.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=a.user_id AND p.id=a.project_id AND p.status='ACTIVE'))`,
    [userId,input.artifactId,input.versionId]);
  const {rows:[meta]}=await select();
  if(!meta)return null;
  const size=Number(meta.bytes);
  if(!Number.isSafeInteger(size)||size<1||size>maxBytes)throw Error("PRIVATE_ATTACHMENT_LIMIT");
  let bytes:Uint8Array;
  if(meta.kind.startsWith("F07:")){
    const file=await readPrivate(pool,userId,input.artifactId,meta.project_id);
    if(!file)return null;
    bytes=file.bytes;
  }else{
    if(!uploads)throw Error("PRIVATE_ATTACHMENT_UNAVAILABLE");
    let file;
    try{file=await uploads.openAttachment(userId,input.artifactId,meta.project_id??undefined);}
    catch(e){
      if(!(e instanceof UploadError)||e.status!==404)throw e;
      file=meta.project_id?await uploads.openProjectText(userId,meta.project_id,input.artifactId):await uploads.openText(userId,input.artifactId);
    }
    if(file.sha256!==meta.sha256||file.bytes!==size){await file.stream.cancel();throw Error("PRIVATE_ATTACHMENT_CHANGED");}
    const reader=file.stream.getReader(),parts:Uint8Array[]=[];let total=0;
    try{for(;;){const next=await reader.read();if(next.done)break;total+=next.value.byteLength;
      if(total>size||total>maxBytes)throw Error("PRIVATE_ATTACHMENT_LIMIT");parts.push(next.value);}}
    finally{await reader.cancel().catch(()=>undefined);reader.releaseLock();}
    bytes=Buffer.concat(parts);
  }
  if(bytes.byteLength!==size||createHash("sha256").update(bytes).digest("hex")!==meta.sha256)throw Error("PRIVATE_ATTACHMENT_INTEGRITY");
  const {rows:[current]}=await select();
  if(!current||current.sha256!==meta.sha256||current.bytes!==meta.bytes||current.project_id!==meta.project_id)return null;
  return {bytes,sha256:meta.sha256};
}
