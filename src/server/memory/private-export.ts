import {createHash} from "node:crypto";
import {z} from "zod";
import type {AuthPool} from "../auth/identity.js";
import {scanSecrets} from "../skills/native-contracts.js";

const collections=["messages","segments","memories","projects","commitments","tasks","artifacts"] as const;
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
    FROM messages m WHERE m.user_id=$1 AND (m.role='USER' OR m.role='ASSISTANT')`,
  segments:`SELECT s.id,jsonb_build_object('id',s.id,'messageId',s.message_id,'part',s.segment_no,'sha256',s.sha256,
    'content',s.content_text,'contentRef',s.content_ref) AS data FROM message_segments s
    JOIN messages m ON m.user_id=s.user_id AND m.id=s.message_id WHERE s.user_id=$1 AND m.role IN ('USER','ASSISTANT')`,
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
};
const aliases:Record<typeof collections[number],string>={messages:"m",segments:"s",memories:"m",projects:"p",commitments:"c",tasks:"t",artifacts:"a"};
const digest=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
/** Private owner export, cursor per collection. Each page is independently
 * verifiable. A multi-page read is NOT an atomic snapshot or backup. */
export async function exportPrivatePage(pool:AuthPool,userId:string,input:z.infer<typeof privateExportQuery>){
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
