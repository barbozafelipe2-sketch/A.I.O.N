import { createHash } from "node:crypto";
import { z } from "zod";
import type { AuthPool, AuthClient } from "../auth/identity.js";
import { netlifyPrivateObjects, privateObjectKey } from "../storage/private-object-store.js";
import { codec, fileLimit } from "../files/codec.js";
import { buildStaticPage, verifyStaticPage } from "./static-page.js";
import { sniffMime } from "../files/mime-sniff.js";
import { ARTIFACT_MIME, verifyArtifactBytes, projectArtifactManifest, type ArtifactManifestEntry } from "./manifest.js";
import { generateCsvArtifact, generateJsonArtifact, generateChatJsonArtifact } from "./text-generation.js";
import { planProduction, type ProductionReceipt, type ProductionStep } from "./production-plan.js";

const formats=z.enum(["pdf","docx","pptx","xlsx","zip","csv","json","html"]);
const uuid=z.string().uuid().toLowerCase();
export const submission=z.object({
  id:uuid,taskRef:uuid,name:z.string().trim().min(1).max(120),kind:formats,
  source:z.enum(["upload","generate"]),value:z.unknown(),
}).strict().refine(input=>input.kind!=="html"||input.source==="generate","HTML_GENERATION_ONLY");
type Input=z.infer<typeof submission>;
type Row={entry:ArtifactManifestEntry;status:string;fingerprint:string};
const hash=(v:string|Uint8Array)=>createHash("sha256").update(v).digest("hex");
const stages=["DRAFT_MANIFEST","GENERATING","REVIEW","CONSOLIDATION","FINAL_MANIFEST"] as const;
const csv=z.object({columns:z.array(z.string()).min(1).max(64),
  rows:z.array(z.array(z.union([z.number().finite(),z.string(),z.boolean(),z.null()])).max(64)).max(10000)}).strict();

async function render(input:Input){
  const {kind,value}=input;
  if(kind==="html"){
    if(input.source!=="generate")throw Error("INVALID_UPLOAD");
    return buildStaticPage(value);
  }
  if(input.source==="upload"){
    if(typeof value!=="string" || !value.length || value.length>Math.ceil(fileLimit/3)*4)throw Error("INVALID_UPLOAD");
    const bytes=Buffer.from(value,"base64");
    if(bytes.toString("base64")!==value)throw Error("INVALID_UPLOAD");
    return bytes;
  }
  if(kind==="csv"||kind==="json"){
    const identity={id:input.id,name:input.name,taskRef:input.taskRef};
    const built=kind==="csv"?generateCsvArtifact({...identity,...csv.parse(value)}):generateJsonArtifact({...identity,value});
    if(!built.ok)throw Error("INVALID_OUTPUT");
    return Buffer.from(built.artifact.content);
  }
  const result=await codec(kind,{value});
  if(!result.bytes)throw Error("NO_OUTPUT");
  return result.bytes;
}

/** Image verification (Bloco 4/7, AION-006): the document codec has no
 * image kinds, so png/jpeg entries verify by magic-byte family plus the
 * manifest size/hash binding. The sniffed family must equal the declared
 * kind — a renamed file of another family never verifies. Returns no text
 * projection; images have none. */
export function verifyImageBytes(entry:ArtifactManifestEntry,bytes:Uint8Array){
  if(entry.kind!=="png"&&entry.kind!=="jpeg")throw Error("INTEGRITY");
  const sniffed=sniffMime(bytes);
  if(sniffed.kind!==entry.kind||sniffed.mime!==ARTIFACT_MIME[entry.kind])throw Error("INTEGRITY");
  if(!verifyArtifactBytes(entry,bytes,ARTIFACT_MIME[entry.kind]).verified)throw Error("INTEGRITY");
  return "";
}

async function verify(entry:ArtifactManifestEntry,bytes:Uint8Array){
  if(entry.kind==="png"||entry.kind==="jpeg")return verifyImageBytes(entry,bytes);
  if(entry.kind==="html"){
    if(!verifyArtifactBytes(entry,bytes,ARTIFACT_MIME.html).verified)throw Error("INTEGRITY");
    return verifyStaticPage(bytes);
  }
  const kind=formats.parse(entry.kind);
  const observation=await codec(kind,{bytes});
  if(!verifyArtifactBytes(entry,bytes,ARTIFACT_MIME[observation.kind]).verified)throw Error("INTEGRITY");
  return observation.text;
}

async function transaction<T>(pool:AuthPool,action:(db:AuthClient)=>Promise<T>){
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const result=await action(db);
    await db.query("COMMIT");
    return result;
  }catch(error){await db.query("ROLLBACK").catch(()=>undefined);throw error;}
  finally{db.release();}
}

async function allowed(db:AuthClient,user:string,task:string,projectId:string|null,reconciling=false){
  const result=await db.query(`SELECT t.id FROM tasks t JOIN users u ON u.id=t.user_id
    WHERE t.user_id=$1 AND t.id=$2 AND t.project_id IS NOT DISTINCT FROM $3::uuid AND u.status='ACTIVE'
      AND (t.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=t.user_id AND p.id=t.project_id AND p.status='ACTIVE'))
      AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
      AND (t.status IN ('RUNNING','COMPLETED') OR ($4::boolean AND t.status='RECONCILING')) FOR SHARE OF t,u`,[user,task,projectId,reconciling]);
  if(!result.rows.length)throw Error("TASK_UNAVAILABLE");
}

const lookup=`SELECT a.status, a.kind AS fingerprint, jsonb_build_object('id',a.id,'taskRef',a.task_id,
 'name',a.display_name,'kind',split_part(a.kind,':',2),'mime',v.mime_type,'sizeBytes',v.byte_size,
 'sha256',v.sha256) AS entry FROM artifacts a
 LEFT JOIN artifact_versions v ON v.artifact_id=a.id AND v.id=a.current_version_id AND v.user_id=a.user_id
 WHERE a.user_id=$1 AND a.id=$2 AND a.kind LIKE 'F07:%'
 AND (a.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=a.user_id AND p.id=a.project_id AND p.status='ACTIVE'))`;

const scopedLookup=lookup+" AND a.project_id IS NOT DISTINCT FROM $3::uuid";

export async function readPrivate(pool:AuthPool,user:string,id:string,projectId:string|null=null){
  const {rows:[row]}=await pool.query<Row>(scopedLookup+" AND a.status='READY' AND v.status='READY'",[user,id,projectId]);
  if(!row)return null;
  const bytes=await netlifyPrivateObjects(fileLimit).read({userId:user,objectId:id,partNo:1},row.entry.sha256);
  if(!bytes)throw Error("MISSING_OBJECT");
  const text=await verify(row.entry,bytes);
  const current=await pool.query(scopedLookup+" AND a.status='READY' AND v.status='READY' AND v.sha256=$4",[user,id,projectId,row.entry.sha256]);
  return current.rows.length?{entry:row.entry,bytes,text}:null;
}

// An authenticated owner may resolve a produced artifact by its id. The
// actual read remains pinned to the project selected by the database.
export async function readOwnedPrivate(pool:AuthPool,user:string,id:string){
  const {rows:[row]}=await pool.query<{project_id:string|null}>("SELECT project_id FROM artifacts WHERE user_id=$1 AND id=$2 AND status='READY'",[user,id]);
  return row?readPrivate(pool,user,id,row.project_id):null;
}

export type ProductionAdvance=Readonly<{status:"DONE";entry:ArtifactManifestEntry}|{status:"PENDING"}>;
type ProductionFence=Readonly<{
  assert: (db:AuthClient)=>Promise<void>;
  creditCheckpoint: (db:AuthClient)=>Promise<void>;
}>;

// An authenticated retry resubmits the same input. Only hashes enter the audit
// trail. A locked artifact row serializes every checkpoint, never a network call.
// The step budget is what makes production incremental across invocations: a
// bounded caller (the production queue) executes a few steps, returns PENDING
// and lets a later invocation resume from the persisted receipts — the plan
// and checkpoints were always durable; only the driver loop was unbounded.
async function runProduction(pool:AuthPool,user:string,input:Input,stepBudget:number,projectId:string|null,renderInput=render,fence?:ProductionFence,reconciling=false):Promise<ProductionAdvance>{
  const {id,taskRef,name,kind}=input;
  if(input.value===undefined)throw Error("INVALID_OUTPUT");
  const inputHash=hash(JSON.stringify(input));
  const fingerprint="F07:"+kind+":"+inputHash;
  const draft={id,taskRef,name,kind,mime:ARTIFACT_MIME[kind]};
  if(!projectArtifactManifest({manifestVersion:1,artifacts:[{...draft,sizeBytes:1,sha256:"0".repeat(64)}]}).entries.length)
    throw Error("INVALID_MANIFEST");
  // Large document inputs are checkpointed in order. Receipt hashes bind
  // every section to its position, previous receipt and exact request.
  const sections:string[][]=[];
  if(input.source==="generate"&&["pdf","docx","pptx"].includes(kind)){
    const paragraphs=z.array(z.string().min(1).max(500000)).min(1).max(kind==="pptx"?80:256).parse(input.value);
    for(let i=0;i<paragraphs.length;i+=16)sections.push(paragraphs.slice(i,i+16));
  }
  const plan:ProductionStep[]=stages.map((stage,i)=>({stage,stepKey:"stage-"+i,inputHash,produces:[id]}));
  plan.splice(1,0,...sections.map((section,i)=>({
    stage:"GENERATING" as const,stepKey:"section-"+i,
    inputHash:hash(JSON.stringify([inputHash,i,section])),produces:[id],
  })));
  const scope={userId:user,objectId:id,partNo:1};
  const store=netlifyPrivateObjects(fileLimit);
  const progress=async(db:AuthClient)=>{
    const {rows:[row]}=await db.query<Row>(scopedLookup+" FOR UPDATE OF a",[user,id,projectId]);
    if(!row||row.entry.taskRef!==taskRef||row.entry.name!==name||row.fingerprint!==fingerprint||!["STAGING","READY"].includes(row.status))throw Error("CONFLICT");
    const {rows}=await db.query<{receipt:ProductionReceipt}>(`SELECT safe_metadata AS receipt FROM audit_events
      WHERE user_id=$1 AND resource_type='ARTIFACT' AND resource_id=$2 AND event_type='ARTIFACT_CHECKPOINT'
      LIMIT 1025`,[user,id]);
    const decision=planProduction(id,plan,rows.map(r=>r.receipt));
    if(decision.status==="BLOCKED"||decision.status==="INVALID")throw Error("CONFLICT");
    return decision;
  };
  await transaction(pool,async db=>{
    await fence?.assert(db);
    await allowed(db,user,taskRef,projectId,reconciling);
    await db.query(`INSERT INTO artifacts(id,user_id,task_id,kind,display_name,status,project_id)
      VALUES($1,$2,$3,$4,$5,'STAGING',$6) ON CONFLICT(id) DO NOTHING`,[id,user,taskRef,fingerprint,name,projectId]);
    await progress(db);
  });
  let executed=0;
  for(let guard=0;guard<=plan.length+1;guard++){
    const decision=await transaction(pool,async db=>{await fence?.assert(db);await allowed(db,user,taskRef,projectId,reconciling);return progress(db);});
    if(decision.status==="DONE"){
      const {rows:[final]}=await pool.query<Row>(scopedLookup+" AND a.status='READY' AND v.status='READY'",[user,id,projectId]);
      if(!final||final.entry.sha256!==decision.completed.at(-1)?.outputHash)throw Error("INTEGRITY");
      return {status:"DONE",entry:final.entry};
    }
    if(executed>=stepBudget)return {status:"PENDING"};
    executed++;
    const {step,previousOutputHash}=decision.next;
    let outputHash=inputHash;
    let entry:ArtifactManifestEntry|undefined;
    if(step.stepKey.startsWith("section-")){
      const n=Number(step.stepKey.slice(8));
      const buffer=Buffer.from(JSON.stringify(sections[n]));
      outputHash=(await store.put({...scope,partNo:n+2},buffer)).sha256;
    }else if(step.stage==="GENERATING"){
      const restored:string[]=[];
      for(const [n,section] of sections.entries()){
        const receipt=decision.completed[n+1];
        const expected=hash(JSON.stringify(section));
        if(receipt?.stepKey!=="section-"+n||receipt.outputHash!==expected)throw Error("INTEGRITY");
        const buffer=await store.read({...scope,partNo:n+2},expected);
        if(!buffer)throw Error("MISSING_OBJECT");
        restored.push(...z.array(z.string()).parse(JSON.parse(Buffer.from(buffer).toString("utf8"))));
      }
      const bytes=await renderInput(sections.length?{...input,value:restored}:input);
      if(!bytes.length||bytes.length>fileLimit)throw Error("FILE_LIMIT");
      await verify({...draft,sizeBytes:bytes.length,sha256:hash(bytes)},bytes);
      outputHash=(await store.put(scope,bytes)).sha256;
    }else if(step.stage!=="DRAFT_MANIFEST"){
      const bytes=await store.read(scope,previousOutputHash!);
      if(!bytes)throw Error("MISSING_OBJECT");
      outputHash=previousOutputHash!;
      entry={...draft,sha256:outputHash,sizeBytes:bytes.length};
      if(step.stage==="REVIEW")await verify(entry,bytes);
    }
    await transaction(pool,async db=>{
      await fence?.assert(db);
      await allowed(db,user,taskRef,projectId,reconciling);
      const latest=await progress(db);
      if(latest.status==="DONE"||latest.next.step.stepKey!==step.stepKey)return;
      if(latest.next.previousOutputHash!==previousOutputHash)throw Error("CONFLICT");
      if(step.stage==="FINAL_MANIFEST"&&entry){
        const {rows:[v]}=await db.query<{id:string}>(`INSERT INTO artifact_versions
          (user_id,artifact_id,version_no,storage_key,sha256,byte_size,mime_type,status)
          VALUES($1,$2,1,$3,$4,$5,$6,'READY') RETURNING id`,[user,id,privateObjectKey(scope,outputHash),outputHash,entry.sizeBytes,entry.mime]);
        await db.query("UPDATE artifacts SET current_version_id=$3,status='READY',updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[user,id,v!.id]);
      }
      await db.query(`INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
        VALUES($1,'SYSTEM','ARTIFACT_CHECKPOINT','ARTIFACT',$2,$3::jsonb,clock_timestamp())`,
        [user,id,JSON.stringify({productionId:id,stepKey:step.stepKey,inputHash:step.inputHash,previousOutputHash,outputHash})]);
      await fence?.creditCheckpoint(db);
    });
  }
  throw Error("CONFLICT");
}

/** Synchronous production: drive the plan to completion in this invocation.
 * Behaviour is unchanged from the original single-loop implementation. */
export async function produce(pool:AuthPool,user:string,input:Input,projectId:string|null=null){
  const result=await runProduction(pool,user,input,Number.POSITIVE_INFINITY,projectId);
  if(result.status!=="DONE")throw Error("CONFLICT");
  return result.entry;
}

/** Only the chat export consumer supplies this envelope after verifying every
 * source segment. The canonical input fingerprint and final manifest are unchanged. */
export async function produceChatJsonExport(pool:AuthPool,user:string,
  identity:Pick<Input,"id"|"taskRef"|"name">,value:{messageId:string;text:string},projectId:string|null){
  const input:Input={id:identity.id,taskRef:identity.taskRef,name:identity.name,kind:"json",source:"generate",value};
  const result=await runProduction(pool,user,input,Number.POSITIVE_INFINITY,projectId,async()=>{
    const built=generateChatJsonArtifact({...identity,messageId:value.messageId,text:value.text});
    if(!built.ok)throw Error("INVALID_OUTPUT");
    return Buffer.from(built.artifact.content);
  });
  if(result.status!=="DONE")throw Error("CONFLICT");
  return result.entry;
}

/** Incremental production: execute at most maxSteps plan steps, persisting a
 * checkpoint per step, and report PENDING when the plan is not finished so a
 * later invocation (queue claim, retry) resumes exactly where this stopped. */
export async function advanceProduction(pool:AuthPool,user:string,input:Input,maxSteps:number,fence?:ProductionFence){
  if(!Number.isSafeInteger(maxSteps)||maxSteps<1||maxSteps>64)throw Error("PRODUCTION_BUDGET_INVALID");
  return runProduction(pool,user,input,maxSteps,null,render,fence);
}

/** Only the mission executor/recovery supplies the immutable operation fence.
 * The normal HTTP and account outbox callers cannot admit a reconciling task.
 * The caller must verify its original operation and reservation on each step. */
export async function advanceMissionArtifactProduction(pool:AuthPool,user:string,input:Input,
  projectId:string|null,fence:ProductionFence,reconciling=false){
  return runProduction(pool,user,input,8,projectId,render,fence,reconciling);
}
