import {createHash,randomUUID} from "node:crypto";
import {z} from "zod";
import type {AuthClient,AuthPool} from "../auth/identity.js";
import {PrivateObjectStore,privateObjectKey} from "./private-object-store.js";
import {decideAttachment} from "../files/mime-sniff.js";

const positive=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const hash=z.string().regex(/^[a-f0-9]{64}$/);
export const uploadInput=z.object({displayName:z.string().trim().min(1).max(240).refine(s=>!/[\\/]/.test(s)&&![...s].some(c=>c.charCodeAt(0)<32||c.charCodeAt(0)===127)),
  mimeType:z.string().min(1).max(120).regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i),
  expectedBytes:positive,sha256:hash.optional(),purpose:z.enum(["CHAT_TEXT","ATTACHMENT"])}).strict();
const manifestSchema=z.object({version:z.literal(1),partBytes:positive,partCount:positive,
  sha256:hash.optional(),bytes:positive.optional()}).strict();
type Manifest=z.infer<typeof manifestSchema>;
type Row={id:string;artifact_id:string;purpose:string;mime_declared:string;actual_mime:string|null;expected_bytes:string;expected_hash:string|null;
  total_parts:number;manifest_ref:string;status:string;failure_reason:string|null;expired:boolean};
type Part={part_no:number;byte_size:string;sha256:string;storage_key:string};
type Policy={partBytes:number;maxUploadBytes:number;ownerQuotaBytes:number;ttlSeconds:number};
export class UploadError extends Error{constructor(readonly status:number,readonly code:string){super(code);}}
export const accountTextManifestSql=`SELECT u.id FROM uploads u
  JOIN users owner ON owner.id=u.user_id AND owner.status='ACTIVE'
  JOIN artifacts a ON a.user_id=u.user_id AND a.id=u.artifact_id AND a.project_id IS NULL
  JOIN artifact_versions v ON v.user_id=a.user_id AND v.artifact_id=a.id AND v.id=a.current_version_id
  WHERE u.user_id=$1 AND a.id=$2 AND a.status='READY' AND u.status='READY'
    AND u.purpose='CHAT_TEXT' AND v.status='READY' AND v.storage_key='manifest:'||u.id::text`;
export const accountAttachmentManifestSql=`SELECT u.id,v.sha256,v.byte_size::text AS version_bytes,v.mime_type
  FROM uploads u
  JOIN users owner ON owner.id=u.user_id AND owner.status='ACTIVE'
  JOIN artifacts a ON a.user_id=u.user_id AND a.id=u.artifact_id AND a.project_id IS NULL
  JOIN artifact_versions v ON v.user_id=a.user_id AND v.artifact_id=a.id AND v.id=a.current_version_id
  WHERE u.user_id=$1 AND a.id=$2 AND a.status='READY' AND u.status='READY'
    AND u.purpose='ATTACHMENT' AND v.status='READY' AND v.storage_key='manifest:'||u.id::text`;
/** Project-scoped twin of accountTextManifestSql (Fase 03): the artifact
 *  must belong to exactly the given project of the same owner. Account
 *  files (project_id IS NULL) never match here, and project files never
 *  match the account query — the two scopes stay disjoint. */
export const projectTextManifestSql=`SELECT u.id FROM uploads u
  JOIN users owner ON owner.id=u.user_id AND owner.status='ACTIVE'
  JOIN artifacts a ON a.user_id=u.user_id AND a.id=u.artifact_id AND a.project_id=$3
  JOIN projects project ON project.id=a.project_id AND project.user_id=a.user_id AND project.status='ACTIVE'
  JOIN artifact_versions v ON v.user_id=a.user_id AND v.artifact_id=a.id AND v.id=a.current_version_id
  WHERE u.user_id=$1 AND a.id=$2 AND a.status='READY' AND u.status='READY'
    AND u.purpose='CHAT_TEXT' AND v.status='READY' AND v.storage_key='manifest:'||u.id::text`;
const projectAttachmentManifestSql=`SELECT u.id,v.sha256,v.byte_size::text AS version_bytes,v.mime_type
  FROM uploads u
  JOIN users owner ON owner.id=u.user_id AND owner.status='ACTIVE'
  JOIN artifacts a ON a.user_id=u.user_id AND a.id=u.artifact_id AND a.project_id=$3
  JOIN projects p ON p.id=a.project_id AND p.user_id=a.user_id AND p.status='ACTIVE'
  JOIN artifact_versions v ON v.user_id=a.user_id AND v.artifact_id=a.id AND v.id=a.current_version_id
  WHERE u.user_id=$1 AND a.id=$2 AND a.status='READY' AND u.status='READY'
    AND u.purpose='ATTACHMENT' AND v.status='READY' AND v.storage_key='manifest:'||u.id::text`;
const digest=(b:Uint8Array)=>createHash("sha256").update(b).digest("hex");
const deny=(status:number,code:string):never=>{throw new UploadError(status,code);};
async function tx<T>(pool:AuthPool,fn:(db:AuthClient)=>Promise<T>):Promise<T>{
  const db=await pool.connect();try{await db.query("BEGIN");const r=await fn(db);await db.query("COMMIT");return r;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
async function activeUploadProject(db:AuthClient|AuthPool,userId:string,projectId:string|null,lock=false){
  if(projectId===null)return;
  if(!z.string().uuid().safeParse(projectId).success)deny(400,"INVALID_PROJECT");
  if(!(await db.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE'"+(lock?" FOR SHARE":""),[userId,projectId])).rows.length)
    deny(404,"UPLOAD_NOT_FOUND");
}
async function row(db:AuthClient|AuthPool,userId:string,id:string,lock=false,projectId:string|null=null):Promise<Row>{
  await activeUploadProject(db,userId,projectId,lock);
  const {rows:[r]}=await db.query<Row>(`SELECT u.id,u.artifact_id,u.purpose,u.mime_declared,u.actual_mime,u.expected_bytes,u.expected_hash,
    u.total_parts,u.manifest_ref,u.status,u.failure_reason,u.expires_at<=clock_timestamp() AS expired
    FROM uploads u JOIN artifacts a ON a.user_id=u.user_id AND a.id=u.artifact_id
    WHERE u.user_id=$1 AND u.id=$2 AND a.project_id IS NOT DISTINCT FROM $3::uuid
      AND (a.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=a.user_id AND p.id=a.project_id AND p.status='ACTIVE'))`+(lock?" FOR UPDATE OF u,a":""),[userId,id,projectId]);
  if(!r)throw new UploadError(404,"UPLOAD_NOT_FOUND");return r;
}
async function parts(db:AuthClient|AuthPool,userId:string,id:string){
  return (await db.query<Part>("SELECT part_no,byte_size,sha256,storage_key FROM upload_parts WHERE user_id=$1 AND upload_id=$2 ORDER BY part_no",[userId,id])).rows;
}
function manifest(r:Row){return manifestSchema.parse(JSON.parse(r.manifest_ref));}
function stage(r:Row){if(r.expired)deny(410,"UPLOAD_EXPIRED");if(r.status!=="STAGING")deny(409,"UPLOAD_NOT_STAGING");}
function expectedPart(r:Row,m:Manifest,n:number){
  if(!Number.isSafeInteger(n)||n<1||n>m.partCount)deny(400,"INVALID_PART");
  return n===m.partCount?Number(r.expected_bytes)-(n-1)*m.partBytes:m.partBytes;
}
export class UploadService{
  constructor(private readonly pool:AuthPool,private readonly objects:PrivateObjectStore,readonly policy:Policy){
    if(!Object.values(policy).every(n=>positive.safeParse(n).success)||policy.partBytes>policy.maxUploadBytes||
      policy.maxUploadBytes>policy.ownerQuotaBytes||Math.ceil(policy.maxUploadBytes/policy.partBytes)>2147483647)throw Error("UPLOAD_POLICY_INVALID");
  }
  async create(userId:string,raw:unknown,projectId:string|null=null){
    const parsed=uploadInput.safeParse(raw);if(!parsed.success)throw new UploadError(400,"INVALID_UPLOAD");
    const input=parsed.data;
    if(input.expectedBytes>this.policy.maxUploadBytes)deny(413,"UPLOAD_LIMIT");
    if(input.purpose==="CHAT_TEXT"&&input.mimeType.toLowerCase()!=="text/plain")deny(415,"CHAT_TEXT_REQUIRES_PLAIN_TEXT");
    return tx(this.pool,async db=>{
      const {rows:[u]}=await db.query("SELECT id FROM users WHERE id=$1 AND status='ACTIVE' FOR UPDATE",[userId]);
      if(!u)deny(404,"OWNER_NOT_FOUND");
      await activeUploadProject(db,userId,projectId,true);
      // Count all reserved bytes, including abandoned/quarantined uploads.
      // Only EXPIRED uploads are excluded: that status is set exclusively by
      // the verified physical orphan cleanup (blobs and part rows deleted),
      // which is what actually releases the quota.
      const {rows:[q]}=await db.query<{total:string}>("SELECT COALESCE(sum(expected_bytes),0)::text AS total FROM uploads WHERE user_id=$1 AND status<>'EXPIRED'",[userId]);
      if(BigInt(q?.total??"0")+BigInt(input.expectedBytes)>BigInt(this.policy.ownerQuotaBytes))deny(413,"OWNER_STORAGE_QUOTA");
      const id=randomUUID(),artifactId=randomUUID(),partCount=Math.ceil(input.expectedBytes/this.policy.partBytes);
      const m:Manifest={version:1,partBytes:this.policy.partBytes,partCount};
      await db.query("INSERT INTO artifacts(id,user_id,project_id,kind,display_name,status) VALUES($1,$2,$5,$3,$4,'STAGING')",[artifactId,userId,input.purpose,input.displayName,projectId]);
      await db.query("INSERT INTO uploads(id,user_id,artifact_id,purpose,mime_declared,expected_bytes,expected_hash,total_parts,manifest_ref,status,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'STAGING',clock_timestamp()+($10::bigint * interval '1 second'))",
        [id,userId,artifactId,input.purpose,input.mimeType.toLowerCase(),input.expectedBytes,input.sha256??null,partCount,JSON.stringify(m),this.policy.ttlSeconds]);
      return {uploadId:id,artifactId,status:"STAGING",partBytes:m.partBytes,partCount,expectedBytes:input.expectedBytes};
    });
  }
  async status(userId:string,id:string,projectId:string|null=null){
    const r=await row(this.pool,userId,id,false,projectId),m=manifest(r);
    const confirmed=(await parts(this.pool,userId,id)).filter(p=>!p.storage_key.startsWith("pending:"));
    return {uploadId:id,artifactId:r.artifact_id,status:r.status,purpose:r.purpose,expired:r.expired,reason:r.failure_reason,
      expectedBytes:Number(r.expected_bytes),partBytes:m.partBytes,partCount:m.partCount,
      confirmed:confirmed.map(p=>({partNo:p.part_no,bytes:Number(p.byte_size),sha256:p.sha256})),
      ...(r.status==="READY"?{contentRef:r.artifact_id,sha256:m.sha256,actualMime:r.actual_mime}:{} )};
  }
  async put(userId:string,id:string,n:number,bytes:Uint8Array,claimedHash:string,projectId:string|null=null){
    if(!hash.safeParse(claimedHash).success||digest(bytes)!==claimedHash)deny(400,"PART_HASH_MISMATCH");
    if(bytes.byteLength>this.policy.partBytes)deny(413,"PART_LIMIT");
    const scope={userId,objectId:id,partNo:n},key=privateObjectKey(scope,claimedHash);
    const pending="pending:"+key;
    // Reserve one immutable hash in SQL before writing to storage, bounding
    // concurrent conflicting writes. No SQL transaction spans blob I/O.
    const existing=await tx(this.pool,async db=>{
      const r=await row(db,userId,id,true,projectId),m=manifest(r);
      if(bytes.byteLength!==expectedPart(r,m,n))deny(400,"PART_SIZE_MISMATCH");
      const {rows:[p]}=await db.query<Part>("SELECT part_no,byte_size,sha256,storage_key FROM upload_parts WHERE user_id=$1 AND upload_id=$2 AND part_no=$3",[userId,id,n]);
      if(p&&(p.sha256!==claimedHash||Number(p.byte_size)!==bytes.byteLength))deny(409,"PART_CONFLICT");
      if(p&&p.storage_key===key&&["STAGING","VERIFYING","READY"].includes(r.status))return true;
      stage(r);
      if(p&&p.storage_key!==pending)deny(409,"PART_SCOPE_MISMATCH");
      if(!p)await db.query("INSERT INTO upload_parts(user_id,upload_id,part_no,byte_size,sha256,storage_key) VALUES($1,$2,$3,$4,$5,$6)",[userId,id,n,bytes.byteLength,claimedHash,pending]);
      return false;
    });
    if(!existing){
      const saved=await this.objects.put(scope,bytes);
      if(saved.ref!==key||saved.sha256!==claimedHash)deny(503,"PART_STORAGE_UNCONFIRMED");
      await tx(this.pool,async db=>{
        const r=await row(db,userId,id,true,projectId);
        const {rows:[p]}=await db.query<Part>("SELECT part_no,byte_size,sha256,storage_key FROM upload_parts WHERE user_id=$1 AND upload_id=$2 AND part_no=$3",[userId,id,n]);
        if(p?.storage_key===key&&["STAGING","VERIFYING","READY"].includes(r.status))return;
        stage(r);
        const {rows}=await db.query("UPDATE upload_parts SET storage_key=$5 WHERE user_id=$1 AND upload_id=$2 AND part_no=$3 AND sha256=$4 AND storage_key=$6 RETURNING id",[userId,id,n,claimedHash,key,pending]);
        if(rows.length!==1)deny(409,"PART_SCOPE_MISMATCH");
      });
    }
    return {partNo:n,sha256:claimedHash,bytes:bytes.byteLength};
  }
  async complete(userId:string,id:string,projectId:string|null=null){
    const snapshot=await tx(this.pool,async db=>{
      const r=await row(db,userId,id,true,projectId),m=manifest(r);
      if(r.status==="READY")return null;
      if(r.expired)deny(410,"UPLOAD_EXPIRED");
      if(!["STAGING","VERIFYING"].includes(r.status))deny(409,"UPLOAD_NOT_COMPLETABLE");
      const ps=await parts(db,userId,id);
      if(ps.length!==m.partCount||ps.some((p,i)=>p.part_no!==i+1||p.storage_key!==privateObjectKey({userId,objectId:id,partNo:p.part_no},p.sha256)||Number(p.byte_size)!==expectedPart(r,m,p.part_no)))deny(409,"UPLOAD_PARTS_MISSING");
      await db.query("UPDATE uploads SET status='VERIFYING',updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[userId,id]);
      return {r,m,ps};
    });
    if(!snapshot)return this.status(userId,id,projectId);
    const {r,m,ps}=snapshot;
    const whole=createHash("sha256");
    const isText=r.purpose==="CHAT_TEXT";
    const decoder=new TextDecoder("utf-8",{fatal:true});
    let total=0,validText=true,nonWhitespace=false;
    const headChunks:Uint8Array[]=[];let headBytes=0;
    for(const p of ps){
      const bytes=await this.objects.read({userId,objectId:id,partNo:p.part_no},p.sha256);
      if(!bytes||bytes.byteLength!==Number(p.byte_size))deny(503,"PART_STORAGE_UNAVAILABLE");
      whole.update(bytes!);total+=bytes!.byteLength;
      if(!isText&&headBytes<512){const take=bytes!.subarray(0,512-headBytes);headChunks.push(take);headBytes+=take.byteLength;}
      if(isText&&validText){try{
        const text=decoder.decode(bytes!,{stream:true});if(text.includes("\0"))validText=false;if(text.trim())nonWhitespace=true;
      }catch{validText=false;}}
    }
    if(isText&&validText){try{if(decoder.decode().trim())nonWhitespace=true;}catch{validText=false;}}
    const sha256=whole.digest("hex");
    // Attachments are decided by real MIME sniffing (magic bytes), not by a
    // blanket pending-scan quarantine: the detected family must match the
    // declared type. Sniffing verifies type only — it is not a malware
    // scan — so unknown or mismatched families remain quarantined.
    const head=new Uint8Array(headBytes);{let o=0;for(const c of headChunks){head.set(c,o);o+=c.byteLength;}}
    const attachment=isText?null:decideAttachment(r.mime_declared,head);
    const reason=total!==Number(r.expected_bytes)||(r.expected_hash!==null&&r.expected_hash!==sha256)?"UPLOAD_HASH_MISMATCH":
      !isText?(attachment?.action==="QUARANTINE"?attachment.reason:null):!validText||!nonWhitespace?"INVALID_UTF8_TEXT":null;
    const readyMime=isText?"text/plain":attachment?.action==="READY"?attachment.actualMime:null;
    await tx(this.pool,async db=>{
      const current=await row(db,userId,id,true,projectId);
      if(current.status==="READY")return;
      if(current.status!=="VERIFYING"||current.expired)deny(409,"UPLOAD_SCOPE_CHANGED");
      if(reason){
        await db.query("UPDATE uploads SET status='QUARANTINED',failure_reason=$3,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[userId,id,reason]);
        await db.query("UPDATE artifacts SET status='QUARANTINED',version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[userId,r.artifact_id]);
        return;
      }
      const final:Manifest={...m,sha256,bytes:total};
      const {rows:[v]}=await db.query<{id:string}>("INSERT INTO artifact_versions(user_id,artifact_id,version_no,storage_key,sha256,byte_size,mime_type,status) VALUES($1,$2,1,$3,$4,$5,$6,'READY') RETURNING id",[userId,r.artifact_id,"manifest:"+id,sha256,total,readyMime]);
      if(!v)throw Error("ARTIFACT_VERSION_MISSING");
      await db.query("UPDATE artifacts SET status='READY',current_version_id=$3,version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[userId,r.artifact_id,v.id]);
      await db.query("UPDATE uploads SET status='READY',actual_mime=$3,manifest_ref=$4,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[userId,id,readyMime,JSON.stringify(final)]);
    });
    return this.status(userId,id,projectId);
  }
  async cancel(userId:string,id:string,projectId:string|null=null){
    await tx(this.pool,async db=>{
      const r=await row(db,userId,id,true,projectId);
      if(r.status==="CANCELLED")return;
      if(!["STAGING","VERIFYING","QUARANTINED"].includes(r.status))deny(409,"READY_UPLOAD_IMMUTABLE");
      await db.query("UPDATE uploads SET status='CANCELLED',updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[userId,id]);
      await db.query("UPDATE artifacts SET status='DELETED',version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[userId,r.artifact_id]);
    });
    return {status:"CANCELLED"};
  }
  /** Stream only an unscoped account-owned READY text manifest. Each part is
   * independently hash-verified before it is emitted. No arbitrary key. */
  async openText(userId:string,artifactId:string){
    const {rows:[u]}=await this.pool.query<{id:string}>(accountTextManifestSql,[userId,artifactId]);
    if(!u)throw new UploadError(404,"CONTENT_NOT_FOUND");
    const r=await row(this.pool,userId,u.id),m=manifest(r),ps=await parts(this.pool,userId,u.id);
    if(!m.sha256||m.bytes!==Number(r.expected_bytes)||ps.length!==m.partCount||ps.some((p,i)=>p.part_no!==i+1||p.storage_key!==privateObjectKey({userId,objectId:u.id,partNo:p.part_no},p.sha256)||Number(p.byte_size)!==expectedPart(r,m,p.part_no)))deny(503,"MANIFEST_INVALID");
    const objects=this.objects,whole=createHash("sha256");let i=0;
    const stream=new ReadableStream<Uint8Array>({async pull(controller){
      try{
        const p=ps[i++];
        if(!p){if(whole.digest("hex")!==m.sha256)throw Error("CONTENT_INTEGRITY");controller.close();return;}
        const b=await objects.read({userId,objectId:u.id,partNo:p.part_no},p.sha256);
        if(!b||b.byteLength!==Number(p.byte_size))throw Error("CONTENT_INTEGRITY");
        whole.update(b);controller.enqueue(b);
      }catch{controller.error(new Error("PRIVATE_CONTENT_UNAVAILABLE"));}
    }});
    return {stream,bytes:m.bytes!,sha256:m.sha256!};
  }
  /** Stream only a READY text manifest owned by the account AND filed
   * under exactly the given project (Fase 03 project file recovery). Same
   * per-part hash verification as openText; the project predicate keeps
   * account files and other projects' files unreachable through here. */
  async openProjectText(userId:string,projectId:string,artifactId:string){
    const {rows:[u]}=await this.pool.query<{id:string}>(projectTextManifestSql,[userId,artifactId,projectId]);
    if(!u)throw new UploadError(404,"CONTENT_NOT_FOUND");
    const r=await row(this.pool,userId,u.id,false,projectId),m=manifest(r),ps=await parts(this.pool,userId,u.id);
    if(!m.sha256||m.bytes!==Number(r.expected_bytes)||ps.length!==m.partCount||ps.some((p,i)=>p.part_no!==i+1||p.storage_key!==privateObjectKey({userId,objectId:u.id,partNo:p.part_no},p.sha256)||Number(p.byte_size)!==expectedPart(r,m,p.part_no)))deny(503,"MANIFEST_INVALID");
    const objects=this.objects,whole=createHash("sha256");let i=0;
    const stream=new ReadableStream<Uint8Array>({async pull(controller){
      try{
        const p=ps[i++];
        if(!p){if(whole.digest("hex")!==m.sha256)throw Error("CONTENT_INTEGRITY");controller.close();return;}
        const b=await objects.read({userId,objectId:u.id,partNo:p.part_no},p.sha256);
        if(!b||b.byteLength!==Number(p.byte_size))throw Error("CONTENT_INTEGRITY");
        whole.update(b);controller.enqueue(b);
      }catch{controller.error(new Error("PRIVATE_CONTENT_UNAVAILABLE"));}
    }});
    return {stream,bytes:m.bytes!,sha256:m.sha256!};
  }
  /** Stream only an unscoped account-owned READY attachment manifest. Same
   * per-part hash verification as openText; the served MIME is the sniffed
   * actual_mime recorded at completion, never the declared claim. */
  async openAttachment(userId:string,artifactId:string,projectId?:string){
    const {rows:[u]}=projectId?
      await this.pool.query<{id:string;sha256?:string;version_bytes?:string;mime_type?:string}>(projectAttachmentManifestSql,[userId,artifactId,projectId]):
      await this.pool.query<{id:string;sha256?:string;version_bytes?:string;mime_type?:string}>(accountAttachmentManifestSql,[userId,artifactId]);
    if(!u)throw new UploadError(404,"CONTENT_NOT_FOUND");
    const r=await row(this.pool,userId,u.id,false,projectId??null),m=manifest(r),ps=await parts(this.pool,userId,u.id);
    if((u.sha256!==m.sha256||Number(u.version_bytes)!==m.bytes||u.mime_type!==r.actual_mime||
      !r.actual_mime||!/^[a-z0-9][a-z0-9!#%+._-]*\/[a-z0-9][a-z0-9!#%+._-]*$/i.test(r.actual_mime)))
      deny(503,"MANIFEST_INVALID");
    if(!m.sha256||!r.actual_mime||m.bytes!==Number(r.expected_bytes)||ps.length!==m.partCount||ps.some((p,i)=>p.part_no!==i+1||p.storage_key!==privateObjectKey({userId,objectId:u.id,partNo:p.part_no},p.sha256)||Number(p.byte_size)!==expectedPart(r,m,p.part_no)))deny(503,"MANIFEST_INVALID");
    const objects=this.objects,whole=createHash("sha256");let i=0;
    const stream=new ReadableStream<Uint8Array>({async pull(controller){
      try{
        const p=ps[i++];
        if(!p){if(whole.digest("hex")!==m.sha256)throw Error("CONTENT_INTEGRITY");controller.close();return;}
        const b=await objects.read({userId,objectId:u.id,partNo:p.part_no},p.sha256);
        if(!b||b.byteLength!==Number(p.byte_size))throw Error("CONTENT_INTEGRITY");
        whole.update(b);controller.enqueue(b);
      }catch{controller.error(new Error("PRIVATE_CONTENT_UNAVAILABLE"));}
    }});
    return {stream,bytes:m.bytes!,sha256:m.sha256!,mime:r.actual_mime!};
  }
  async confirmAccountAttachment(userId:string,artifactId:string,expected:{sha256:string;bytes:number;mime:string}){
    return this.confirmAttachment(userId,artifactId,expected);
  }
  async confirmAttachment(userId:string,artifactId:string,expected:{sha256:string;bytes:number;mime:string},projectId?:string){
    const {rows:[u]}=await this.pool.query<{sha256:string;version_bytes:string;mime_type:string}>(
      projectId?projectAttachmentManifestSql:accountAttachmentManifestSql,
      projectId?[userId,artifactId,projectId]:[userId,artifactId]);
    if(!u||u.sha256!==expected.sha256||Number(u.version_bytes)!==expected.bytes||u.mime_type!==expected.mime)
      throw new UploadError(409,"PDF_REFERENCE_CHANGED");
  }
  /** Read only the verified blob parts covering the requested original bytes. */
  async readTextRange(userId:string,artifactId:string,offset:number,length:number,sourceHash:string,projectId?:string){
    return this.readVerifiedTextRange(userId,artifactId,offset,length,sourceHash,projectId,false);
  }
  /** A library preview may read plain-text attachments, without authorizing
   * them as CHAT_TEXT or changing the worker's separate source policy. */
  async readLibraryTextRange(userId:string,artifactId:string,offset:number,length:number,sourceHash:string,projectId?:string){
    return this.readVerifiedTextRange(userId,artifactId,offset,length,sourceHash,projectId,true);
  }
  private async readVerifiedTextRange(userId:string,artifactId:string,offset:number,length:number,sourceHash:string,projectId:string|undefined,library:boolean){
    const scopedQuery=projectId?projectTextManifestSql:accountTextManifestSql;
    const sourceQuery=library?scopedQuery.replace("u.purpose='CHAT_TEXT'",
      "u.purpose IN ('CHAT_TEXT','ATTACHMENT') AND (v.mime_type LIKE 'text/%' OR v.mime_type='application/json')"):scopedQuery;
    const lookup=async()=>(await this.pool.query<{id:string}>(sourceQuery+(projectId?" AND v.sha256=$4":" AND v.sha256=$3"),
      projectId?[userId,artifactId,projectId,sourceHash]:[userId,artifactId,sourceHash])).rows[0];
    const u=await lookup();
    if(!u)throw new UploadError(404,"CONTENT_NOT_FOUND");
    const r=await row(this.pool,userId,u.id,false,projectId??null),m=manifest(r);
    if(m.sha256!==sourceHash||m.bytes!==Number(r.expected_bytes)||!Number.isSafeInteger(offset)||!Number.isSafeInteger(length)||offset<0||length<1||!Number.isSafeInteger(offset+length)||offset+length>m.bytes!)deny(409,"CONTENT_RANGE_INVALID");
    const first=Math.floor(offset/m.partBytes)+1,last=Math.floor((offset+length-1)/m.partBytes)+1;
    const {rows:ps}=await this.pool.query<Part>("SELECT part_no,byte_size,sha256,storage_key FROM upload_parts WHERE user_id=$1 AND upload_id=$2 AND part_no BETWEEN $3 AND $4 ORDER BY part_no",[userId,u.id,first,last]);
    if(ps.length!==last-first+1||ps.some((p,i)=>p.part_no!==first+i||p.storage_key!==privateObjectKey({userId,objectId:u.id,partNo:p.part_no},p.sha256)||Number(p.byte_size)!==expectedPart(r,m,p.part_no)))deny(503,"MANIFEST_INVALID");
    const result=new Uint8Array(length);let written=0;
    for(const p of ps){
      const data=await this.objects.read({userId,objectId:u.id,partNo:p.part_no},p.sha256);
      if(!data||data.byteLength!==Number(p.byte_size))throw new UploadError(503,"CONTENT_INTEGRITY");
      const start=(p.part_no-1)*m.partBytes;
      const selected=data.subarray(Math.max(0,offset-start),Math.min(data.byteLength,offset+length-start));
      result.set(selected,written);written+=selected.byteLength;
    }
    if(written!==length)deny(503,"CONTENT_RANGE_INCOMPLETE");
    if(library&&(await lookup())?.id!==u.id)deny(409,"CONTENT_SCOPE_CHANGED");
    return result;
  }

}
