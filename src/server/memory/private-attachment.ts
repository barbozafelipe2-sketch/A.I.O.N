import {createHash} from "node:crypto";
import {z} from "zod";
import type {AuthPool} from "../auth/identity.js";
import {netlifyPrivateObjects,privateObjectKey,type PrivateObjectStore} from "../storage/private-object-store.js";
import type {UploadService} from "../storage/uploads.js";
import {fileLimit} from "../files/codec.js";
import {libraryEnabled} from "../artifacts/flags.js";

const decimal=z.string().regex(/^(0|[1-9][0-9]*)$/).transform(Number).pipe(z.number().int().nonnegative().safe());
const chunkLimit=2*1024*1024;
export const privateAttachmentQuery=z.object({scope:z.literal("account"),collection:z.literal("attachment"),
  artifactId:z.string().uuid().toLowerCase(),versionId:z.string().uuid().toLowerCase(),
  offset:decimal.optional(),length:decimal.pipe(z.number().min(1).max(chunkLimit)).optional()}).strict();
const sha=z.string().regex(/^[a-f0-9]{64}$/);
const positive=z.number().int().positive().safe();
const manifestSchema=z.object({version:z.literal(1),partBytes:positive,partCount:positive,sha256:sha,bytes:positive}).strict();
type Meta={project_id:string|null;kind:string;sha256:string;bytes:string;mime_type:string;storage_key:string;version_no:number};
type UploadRow={id:string;artifact_id:string;purpose:string;actual_mime:string|null;expected_bytes:string;total_parts:number;manifest_ref:string;expected_hash:string|null};
type Part={part_no:number;byte_size:string;sha256:string;storage_key:string};
const digest=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
function sameMeta(a:Meta,b:Meta){return a.project_id===b.project_id&&a.kind===b.kind&&a.sha256===b.sha256&&a.bytes===b.bytes&&a.mime_type===b.mime_type&&a.storage_key===b.storage_key&&a.version_no===b.version_no;}

/** Export exactly one immutable READY version. Older versions are not
 * silently substituted by current_version_id. Multipart reads verify each
 * original part against its immutable storage address; the client checks
 * the full hash once all ranges have been assembled. No signed URL or
 * storage key is returned to the caller. */
export async function exportPrivateAttachment(pool:AuthPool,uploads:UploadService|null,userId:string,
  input:z.infer<typeof privateAttachmentQuery>,objects:(max:number)=>PrivateObjectStore=netlifyPrivateObjects){
  const select=()=>pool.query<Meta>(`SELECT a.project_id,a.kind,v.sha256,v.byte_size::text AS bytes,v.mime_type,v.storage_key,v.version_no
    FROM artifacts a JOIN users owner ON owner.id=a.user_id AND owner.status='ACTIVE'
    JOIN artifact_versions v ON v.user_id=a.user_id AND v.artifact_id=a.id
    WHERE a.user_id=$1 AND a.id=$2 AND v.id=$3 AND a.status='READY' AND v.status IN ('READY','SUPERSEDED')
      AND (a.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=a.user_id AND p.id=a.project_id AND p.status='ACTIVE'))`,
    [userId,input.artifactId,input.versionId]);
  const {rows:[meta]}=await select();
  if(!meta)return null;
  const size=Number(meta.bytes);
  if(!Number.isSafeInteger(size)||size<1||!sha.safeParse(meta.sha256).success)throw Error("PRIVATE_ATTACHMENT_INTEGRITY");
  const offset=input.offset??0;
  if(offset>=size||!Number.isSafeInteger(offset+(input.length??chunkLimit)))throw Error("PRIVATE_ATTACHMENT_RANGE");
  const length=Math.min(input.length??chunkLimit,size-offset);
  let bytes:Uint8Array;
  if(meta.storage_key===privateObjectKey({userId,objectId:input.artifactId,partNo:1},meta.sha256)&&meta.kind.startsWith("F07:")){
    // Produced files are stored as a single immutable object. Their existing
    // production limit remains; export does not create a larger object.
    if(!libraryEnabled()||size>fileLimit)throw Error("PRIVATE_ATTACHMENT_UNAVAILABLE");
    const original=await objects(fileLimit).read({userId,objectId:input.artifactId,partNo:1},meta.sha256);
    if(!original||original.byteLength!==size)throw Error("PRIVATE_ATTACHMENT_INTEGRITY");
    bytes=original.slice(offset,offset+length);
  }else if(meta.storage_key.startsWith("manifest:")){
    if(!uploads)throw Error("PRIVATE_ATTACHMENT_UNAVAILABLE");
    const uploadId=z.string().uuid().parse(meta.storage_key.slice("manifest:".length));
    const {rows:[u]}=await pool.query<UploadRow>(`SELECT id,artifact_id,purpose,actual_mime,expected_bytes,total_parts,manifest_ref,expected_hash
      FROM uploads WHERE user_id=$1 AND id=$2 AND artifact_id=$3 AND status='READY' AND purpose IN ('CHAT_TEXT','ATTACHMENT')`,
      [userId,uploadId,input.artifactId]);
    if(!u)throw Error("PRIVATE_ATTACHMENT_INTEGRITY");
    const m=manifestSchema.parse(JSON.parse(u.manifest_ref));
    if(m.sha256!==meta.sha256||m.bytes!==size||Number(u.expected_bytes)!==size||
      (u.expected_hash!==null&&u.expected_hash!==m.sha256)||m.partCount!==Math.ceil(size/m.partBytes)||
      m.partCount!==u.total_parts||m.partBytes>uploads.policy.partBytes||
      (u.purpose==="ATTACHMENT"&&u.actual_mime!==meta.mime_type)||
      (u.purpose==="CHAT_TEXT"&&!meta.mime_type.startsWith("text/plain")))
      throw Error("PRIVATE_ATTACHMENT_INTEGRITY");
    const first=Math.floor(offset/m.partBytes)+1,last=Math.floor((offset+length-1)/m.partBytes)+1;
    if(last-first+1>4096)throw Error("PRIVATE_ATTACHMENT_RANGE");
    const {rows:parts}=await pool.query<Part>(`SELECT part_no,byte_size,sha256,storage_key FROM upload_parts
      WHERE user_id=$1 AND upload_id=$2 AND part_no BETWEEN $3 AND $4 ORDER BY part_no`,[userId,uploadId,first,last]);
    if(parts.length!==last-first+1)throw Error("PRIVATE_ATTACHMENT_INTEGRITY");
    const store=objects(uploads.policy.partBytes),result=new Uint8Array(length);let written=0;
    for(const [i,part] of parts.entries()){
      const n=first+i,start=(n-1)*m.partBytes,expected=Math.min(m.partBytes,size-start);
      if(part.part_no!==n||Number(part.byte_size)!==expected||!sha.safeParse(part.sha256).success||
        part.storage_key!==privateObjectKey({userId,objectId:uploadId,partNo:n},part.sha256))throw Error("PRIVATE_ATTACHMENT_INTEGRITY");
      const original=await store.read({userId,objectId:uploadId,partNo:n},part.sha256);
      if(!original||original.byteLength!==expected)throw Error("PRIVATE_ATTACHMENT_INTEGRITY");
      const piece=original.subarray(Math.max(0,offset-start),Math.min(expected,offset+length-start));
      result.set(piece,written);written+=piece.byteLength;
    }
    if(written!==length)throw Error("PRIVATE_ATTACHMENT_INTEGRITY");
    bytes=result;
  }else throw Error("PRIVATE_ATTACHMENT_UNAVAILABLE");
  if(bytes.byteLength!==length||(offset===0&&length===size&&digest(bytes)!==meta.sha256))throw Error("PRIVATE_ATTACHMENT_INTEGRITY");
  const {rows:[current]}=await select();
  if(!current||!sameMeta(meta,current))return null;
  return {bytes,sha256:digest(bytes),artifactSha256:meta.sha256,versionId:input.versionId,
    versionNo:meta.version_no,offset,length,totalBytes:size,nextOffset:offset+length<size?offset+length:null};
}
