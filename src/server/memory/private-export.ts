import {createHash} from "node:crypto";
import {z} from "zod";
import type {AuthPool} from "../auth/identity.js";
import type {AuthSql} from "../auth/postgres.js";
import {scanSecrets} from "../skills/native-contracts.js";

const collections=["messages","segments","memories","projects","commitments","tasks","artifacts","artifact_versions","memory_sources","summaries","routines","occurrences","context_links"] as const;
export const privateExportQuery=z.object({
  scope:z.literal("account"),collection:z.enum(collections),
  after:z.string().uuid().optional(),format:z.enum(["json","jsonl"]).default("json"),
}).strict();
// Closed server-side projections: never dump tables, credentials, approvals,
// worker payloads, or sensitive operational configuration.
const projections:Record<typeof collections[number],string>={
  messages:`SELECT m.id,jsonb_build_object('id',m.id,'conversationId',m.conversation_id,'projectId',m.project_id,
    'seq',m.seq,'role',m.role,'status',m.status,'version',m.version,'content',m.content_text,
    'contentRef',m.content_ref,'replyTo',m.reply_to_id,'revisionOf',m.revision_of_id,'createdAt',m.created_at) AS data
    FROM messages m WHERE m.user_id=$1 AND (m.role='USER' OR m.role='ASSISTANT')
    AND NOT EXISTS (SELECT 1 FROM memories b JOIN memory_sources s ON s.user_id=b.user_id AND s.memory_id=b.id
      WHERE b.user_id=m.user_id AND b.project_id IS NOT DISTINCT FROM m.project_id AND b.status IN ('DELETED','REVOKED')
        AND s.source_type='MESSAGE' AND s.source_id IN (m.id::text,m.reply_to_id::text))`,
  segments:`SELECT s.id,jsonb_build_object('id',s.id,'messageId',s.message_id,'part',s.segment_no,'sha256',s.sha256,
    'content',s.content_text,'contentRef',s.content_ref) AS data FROM message_segments s
    JOIN messages m ON m.user_id=s.user_id AND m.id=s.message_id WHERE s.user_id=$1 AND m.role IN ('USER','ASSISTANT')
    AND NOT EXISTS (SELECT 1 FROM memories b JOIN memory_sources ms ON ms.user_id=b.user_id AND ms.memory_id=b.id
      WHERE b.user_id=m.user_id AND b.project_id IS NOT DISTINCT FROM m.project_id AND b.status IN ('DELETED','REVOKED')
        AND ms.source_type='MESSAGE' AND ms.source_id IN (m.id::text,m.reply_to_id::text))`,
  memories:`SELECT m.id,jsonb_build_object('id',m.id,'projectId',m.project_id,'category',m.category,'type',m.type,
    'status',m.status,'version',m.version,'content',m.content,'sensitivity',m.sensitivity,
    'confirmedAt',m.last_confirmed_at,'supersedesId',m.supersedes_id) AS data FROM memories m
    WHERE m.user_id=$1 AND m.status NOT IN ('DELETED','REVOKED')`,
  projects:`SELECT p.id,jsonb_build_object('id',p.id,'name',p.name,'description',p.description,'status',p.status,'version',p.version) AS data FROM projects p WHERE p.user_id=$1`,
  commitments:`SELECT c.id,jsonb_build_object('id',c.id,'projectId',c.project_id,'taskId',c.task_id,'title',c.title,
    'status',c.status,'dueAt',c.due_at,'version',c.version) AS data FROM commitments c WHERE c.user_id=$1`,
  tasks:`SELECT t.id,jsonb_build_object('id',t.id,'projectId',t.project_id,'conversationId',t.conversation_id,'kind',t.kind,
    'title',t.title,'objective',t.objective,'status',t.status,'deadlineAt',t.deadline_at,'version',t.version) AS data FROM tasks t WHERE t.user_id=$1`,
  artifacts:`SELECT a.id,jsonb_build_object('id',a.id,'projectId',a.project_id,'taskId',a.task_id,'kind',a.kind,
    'name',a.display_name,'status',a.status,'currentVersionId',a.current_version_id,'version',a.version) AS data FROM artifacts a WHERE a.user_id=$1`,
  artifact_versions:`SELECT v.id,jsonb_build_object('id',v.id,'artifactId',v.artifact_id,'version',v.version_no,'sha256',v.sha256,
    'bytes',v.byte_size::text,'mime',v.mime_type,'status',v.status,
    'downloadable',v.status IN ('READY','SUPERSEDED') AND a.status='READY' AND
      (v.storage_key LIKE 'manifest:%' OR (a.kind LIKE 'F07:%' AND v.storage_key LIKE 'v1/%')),
    'isCurrent',a.current_version_id=v.id) AS data FROM artifact_versions v
    JOIN artifacts a ON a.id=v.artifact_id AND a.user_id=v.user_id WHERE v.user_id=$1`,
  memory_sources:`SELECT s.id,jsonb_build_object('id',s.id,'memoryId',s.memory_id,'sourceType',s.source_type,'sourceId',s.source_id,'sourceVersion',s.source_version) AS data
    FROM memory_sources s JOIN memories m ON m.user_id=s.user_id AND m.id=s.memory_id WHERE s.user_id=$1 AND m.status NOT IN ('DELETED','REVOKED')`,
  summaries:`SELECT s.id,jsonb_build_object('id',s.id,'conversationId',s.conversation_id,'projectId',s.project_id,'start',s.source_seq_start,
    'end',s.source_seq_end,'content',s.content,'valid',s.valid) AS data FROM context_summaries s WHERE s.user_id=$1 AND s.valid`,
  routines:`SELECT r.id,jsonb_build_object('id',r.id,'projectId',r.project_id,'name',r.name,'enabled',r.enabled,'nextDueAt',r.next_due_at,
    'scheduleVersion',r.schedule_version,'version',r.version) AS data FROM routines r WHERE r.user_id=$1`,
  occurrences:`SELECT o.id,jsonb_build_object('id',o.id,'routineId',o.routine_id,'taskId',o.task_id,'scheduledFor',o.scheduled_for,
    'status',o.status,'scheduleVersion',o.schedule_version) AS data FROM occurrences o WHERE o.user_id=$1`,
  context_links:`SELECT l.id,jsonb_build_object('id',l.id,'projectId',l.project_id,'entityType',l.entity_type,
    'entityId',l.entity_id,'relation',l.relation) AS data FROM project_context_links l WHERE l.user_id=$1`,
};
const aliases:Record<typeof collections[number],string>={messages:"m",segments:"s",memories:"m",projects:"p",commitments:"c",tasks:"t",artifacts:"a",artifact_versions:"v",memory_sources:"s",summaries:"s",routines:"r",occurrences:"o",context_links:"l"};
const digest=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
/** Private owner export, cursor per collection. Each page is independently
 * verifiable. A multi-page read is NOT an atomic snapshot or backup. */
export async function exportPrivatePage(pool:AuthSql,userId:string,input:z.infer<typeof privateExportQuery>){
  const alias=aliases[input.collection],limit=32;
  const {rows}=await pool.query<{id:string;data:unknown}>(`
    SELECT id,CASE WHEN octet_length(data::text)<=131072 THEN data ELSE NULL END AS data
    FROM (${projections[input.collection]} AND ($2::uuid IS NULL OR ${alias}.id>$2::uuid)
      ORDER BY ${alias}.id LIMIT $3) page ORDER BY id`,
    [userId,input.after??null,limit+1]);
  const records:unknown[]=[];let bytes=0,processed=0,omitted=0,after=input.after??null;
  for(const row of rows.slice(0,limit)){
    const serialized=row.data===null?null:JSON.stringify(row.data);
    const reason=serialized===null?"RECORD_TOO_LARGE":scanSecrets({text:serialized}).totalFindings>0?"SECRET_SCAN":null;
    const record=reason?{id:row.id,omitted:reason}:{id:row.id,data:row.data};
    const size=Buffer.byteLength(JSON.stringify(record),"utf8")+1;
    if(bytes+size>786432)break;
    bytes+=size;records.push(record);if(reason)omitted++;processed++;after=row.id;
  }
  const hasMore=rows.length>processed;
  const manifest={schemaVersion:1,scope:"OWNER_ACCOUNT_PAGE",collection:input.collection,
    after:input.after??null,nextAfter:hasMore?after:null,hasMore,count:processed,omitted,
    recordsSha256:digest(JSON.stringify(records)),archiveComplete:false,attachmentBytesIncluded:false,
    consistency:"LIVE_PAGINATED_NOT_SNAPSHOT"};
  const body=input.format==="jsonl"?[JSON.stringify({kind:"manifest",...manifest}),...records.map(record=>JSON.stringify({kind:"record",record}))].join("\n")+"\n":JSON.stringify({manifest,records});
  return {body};
}

/** A bounded, atomic database export. If it cannot fit, fail explicitly;
 * use the paged endpoint for larger accounts, never label that a snapshot.
 * File contents are separately version-pinned by the attachment endpoint. */
export async function exportPrivateSnapshot(pool:AuthPool,userId:string,format:"json"|"jsonl"){
  const db=await pool.connect();
  try{
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.query("SET LOCAL statement_timeout='8s'");
    const records:unknown[]=[];let bytes=0,omitted=0;
    for(const collection of collections){
      let after:string|undefined;
      for(;;){
        const page=await exportPrivatePage(db,userId,{scope:"account",collection,after,format:"json"});
        const parsed=JSON.parse(page.body) as {manifest:{nextAfter:string|null;hasMore:boolean;omitted:number};records:unknown[]};
        for(const record of parsed.records){
          const entry={collection,record};
          bytes+=Buffer.byteLength(JSON.stringify(entry),"utf8")+1;
          if(bytes>2_000_000||records.length>=5000)throw Error("PRIVATE_SNAPSHOT_LIMIT");
          records.push(entry);
        }
        omitted+=parsed.manifest.omitted;
        if(!parsed.manifest.hasMore)break;
        if(!parsed.manifest.nextAfter||parsed.manifest.nextAfter===after)throw Error("PRIVATE_SNAPSHOT_CURSOR");
        after=parsed.manifest.nextAfter;
      }
    }
    await db.query("COMMIT");
    const manifest={schemaVersion:1,scope:"OWNER_ACCOUNT_SNAPSHOT",consistency:"REPEATABLE_READ",
      count:records.length,omitted,recordsSha256:digest(JSON.stringify(records)),
      archiveComplete:false,attachmentBytesIncluded:false};
    return format==="jsonl"?[JSON.stringify({kind:"manifest",...manifest}),...records.map(record=>JSON.stringify({kind:"record",record}))].join("\n")+"\n":JSON.stringify({manifest,records});
  }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
