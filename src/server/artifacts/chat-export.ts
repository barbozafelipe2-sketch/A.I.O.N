import { documentMissionEnabled } from "../chat/document-mission.js";
import { exportEnabled, productionQueueEnabled } from "./flags.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuthPool } from "../auth/identity.js";
import { GOOGLE_ISSUER } from "../auth/oidc.js";
import { readChatExportText } from "./chat-export-text.js";
import { produce, produceChatJsonExport } from "./delivery.js";
import { MAX_FAILED_CLAIMS, MAX_TOTAL_CLAIMS, productionAttemptsChargedSql } from "./production-queue.js";
import { openExternalReferenceForExport, type ExternalReadOptions } from "../queue/approved-external-read.js";

export const exportKind=z.enum(["docx","pdf","json","xlsx","csv","pptx","zip"]);
type Format=z.infer<typeof exportKind>;

const CELL_MAX=32767,ROW_MAX=10000,SLIDE_CHARS=800,SLIDE_MAX=80;

/** Keep an astral character intact at a UTF-16 length boundary. */
function textCut(text:string,end:number){
  const prev=text.charCodeAt(end-1),next=text.charCodeAt(end);
  return prev>=0xD800&&prev<=0xDBFF&&next>=0xDC00&&next<=0xDFFF?end-1:end;
}

/** Shape the full answer text into the value each format's generator
 * accepts. The codec already produced every one of these formats; the
 * export queue simply never offered them. Shaping is deterministic and
 * bounded by the generators' own limits — anything beyond them throws
 * EXPORT_LIMIT instead of producing a truncated file. */
export function exportValue(kind:Format,messageId:string,text:string):unknown{
  if(kind==="json")return {messageId,text};
  if(kind==="docx"||kind==="pdf")return [text];
  if(kind==="zip")return [{name:"resposta.txt",text}];
  if(kind==="pptx"){
    const slides:string[]=[];
    let rest=text;
    while(rest.length>0){
      if(slides.length>=SLIDE_MAX)throw Error("EXPORT_LIMIT");
      if(rest.length<=SLIDE_CHARS){slides.push(rest);break;}
      const window=rest.slice(0,SLIDE_CHARS);
      const cut=Math.max(window.lastIndexOf("\n"),window.lastIndexOf(". "));
      const end=textCut(rest,cut>400?cut+1:SLIDE_CHARS);
      slides.push(rest.slice(0,end));
      rest=rest.slice(end);
      if(rest.length===0)break;
    }
    return slides.length?slides:[text];
  }
  // xlsx and csv share the row shaping: one row per line while that fits
  // the row cap, otherwise lines are packed into full cells. Long lines
  // are split across rows; nothing is dropped.
  const lines=text.split("\n");
  const rows:string[][]=[];
  const pushChunks=(line:string)=>{
    if(!line){rows.push([""]);return;}
    for(let offset=0;offset<line.length;){
      const end=textCut(line,Math.min(offset+CELL_MAX,line.length));
      rows.push([line.slice(offset,end)]);offset=end;
    }
  };
  if(lines.length<=ROW_MAX-100){
    for(const line of lines)pushChunks(line);
  }else{
    let cell:string|null=null;
    for(const line of lines){
      const piece:string=cell===null?line:cell+"\n"+line;
      if(piece.length<=CELL_MAX){cell=piece;continue;}
      if(cell!==null)rows.push([cell]);
      cell=null;
      if(line.length>CELL_MAX)pushChunks(line);else cell=line;
    }
    if(cell!==null||rows.length===0)rows.push([cell??""]);
  }
  if(rows.length>ROW_MAX)throw Error("EXPORT_LIMIT");
  return kind==="xlsx"?rows:{columns:["Texto"],rows};
}
type Message={conversation_id:string;is_main:boolean;has_source_grants:boolean;id:string;generation_id:string;version:number;task_id:string;has_external_read:boolean};
const origin=`SELECT m.id,m.generation_id,m.version,m.conversation_id,t.id AS task_id,
  EXISTS(SELECT 1 FROM conversations c WHERE c.user_id=m.user_id AND c.id=m.conversation_id AND c.kind='MAIN') AS is_main,
  COALESCE(t.acceptance ?| ARRAY['externalRead','chatReferences'],false) AS has_source_grants,
  COALESCE(t.acceptance ? 'externalRead' AND t.acceptance->'externalReadDeclined' IS DISTINCT FROM 'true'::jsonb,false) AS has_external_read FROM messages m
  JOIN tasks t ON t.user_id=m.user_id AND t.conversation_id=m.conversation_id AND t.result_ref=m.id::text AND t.kind='CHAT'
  JOIN users u ON u.id=m.user_id AND u.status='ACTIVE'
  WHERE m.user_id=$1 AND m.id=$2 AND m.project_id IS NOT DISTINCT FROM $3::uuid
  AND t.project_id IS NOT DISTINCT FROM $3::uuid
  AND (m.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p
    WHERE p.id=m.project_id AND p.user_id=m.user_id AND p.status='ACTIVE'))
  AND m.role='ASSISTANT' AND m.status='COMPLETE' AND m.generation_id IS NOT NULL
  AND t.status='COMPLETED' AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM messages newer WHERE newer.user_id=m.user_id
    AND newer.conversation_id=m.conversation_id AND newer.revision_of_id IN (m.id,m.reply_to_id))`;

function receiptFields(task:"$3"|"t.id"){
  return `    (SELECT count(*)::int FROM audit_events e WHERE e.user_id=o.user_id AND e.resource_type='ARTIFACT'
      AND e.resource_id=o.aggregate_id::text AND e.event_type='ARTIFACT_CHECKPOINT') AS checkpoints,
    CASE WHEN a.status='READY' AND a.task_id=${task} THEN 'READY'
      WHEN o.published_at IS NOT NULL OR (COALESCE(o.claimed_until<=now(),true) AND (
        (o.event_type='ARTIFACT_EXPORT' AND o.delivery_count>=4) OR
        (o.event_type='ARTIFACT_PRODUCE' AND
          ((${productionAttemptsChargedSql})>=${MAX_FAILED_CLAIMS} OR o.delivery_count>=${MAX_TOTAL_CLAIMS}))
      )) THEN 'FAILED'
      ELSE 'QUEUED' END`;
}

// One view of the chat task and its F07 receipt. No second executor,
// prompt copy, or billable mission is created for the dashboard.
export async function listDocumentMissions(pool:AuthPool,user:string){
  const {rows}=await pool.query(`SELECT t.id,q.seq,t.status AS phase,
    CASE WHEN o.id IS NULL THEN NULL ELSE receipt.state END AS delivery,
    receipt.checkpoints,CASE WHEN receipt.state='READY' THEN a.id ELSE NULL END AS file
    FROM tasks t JOIN conversations c ON c.id=t.conversation_id AND c.user_id=t.user_id AND c.kind='MAIN'
    JOIN messages q ON q.id=t.source_message_id AND q.user_id=t.user_id AND q.conversation_id=c.id
    LEFT JOIN messages m ON m.id::text=t.result_ref AND m.user_id=t.user_id AND m.conversation_id=c.id
      AND m.reply_to_id=q.id AND m.role='ASSISTANT' AND m.status='COMPLETE' AND m.project_id IS NULL
    LEFT JOIN outbox o ON o.user_id=t.user_id AND o.event_type='ARTIFACT_PRODUCE'
      AND o.event_key=concat('F07:',t.user_id,':',m.id,':',m.version,':pdf')
    LEFT JOIN artifacts a ON a.user_id=t.user_id AND a.id=o.aggregate_id AND a.project_id IS NULL
    CROSS JOIN LATERAL (SELECT ${receiptFields("t.id")} AS state) receipt
    WHERE t.user_id=$1 AND t.kind='CHAT' AND t.project_id IS NULL AND q.project_id IS NULL
      AND t.acceptance->>'documentMissionV1'='pdf'
      AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.user_id=t.user_id AND n.conversation_id=c.id
        AND n.revision_of_id IN (q.id,m.id))
    ORDER BY t.created_at DESC,t.id DESC LIMIT 20`,[user]);
  return rows;
}

export async function chatExport(pool:Pick<AuthPool,"query">,user:string,message:string,kind:Format,enqueue:boolean,projectId:string|null=null){
  const {rows:[m]}=await pool.query<Message>(origin,[user,message,projectId]);
  if(!m)return null;
  const key=["F07",user,...(projectId?[projectId]:[]),message,m.version,kind].join(":");
  if(enqueue){
    // The canonical F07 key spans both variants. A retry never reselects
    // the consumer for the receipt already stored under this key.
    const fromChat=projectId===null&&m.is_main&&!m.has_source_grants&&((kind==="pdf"&&documentMissionEnabled())||((kind==="pdf"||kind==="docx")&&productionQueueEnabled()));
    const payload=fromChat?{chatDocumentV1:{kind,source:{
      conversationId:m.conversation_id,messageId:message,taskId:m.task_id,generationId:m.generation_id,version:m.version,
    }}}:{message,kind,version:m.version,generation:m.generation_id,...(projectId?{projectId}:{})};
    await pool.query(`INSERT INTO outbox(user_id,event_type,aggregate_id,event_key,payload)
      SELECT $1,$5,$2,$3,$4::jsonb FROM system_controls WHERE user_id=$1 AND dispatch_enabled
      ON CONFLICT(event_key) DO NOTHING`,[user,randomUUID(),key,JSON.stringify(payload),fromChat?"ARTIFACT_PRODUCE":"ARTIFACT_EXPORT"]);
  }
  const {rows:[row]}=await pool.query<{id:string;state:string}>(`SELECT o.aggregate_id AS id,
    ${receiptFields("$3")} AS state
    FROM outbox o LEFT JOIN artifacts a ON a.id=o.aggregate_id AND a.user_id=o.user_id AND a.project_id IS NOT DISTINCT FROM $4::uuid
    WHERE o.user_id=$1 AND o.event_type IN ('ARTIFACT_EXPORT','ARTIFACT_PRODUCE') AND o.event_key=$2`,[user,key,m.task_id,projectId]);
  return row??{state:enqueue?"DISABLED":"NEW"};
}

type Claim={id:string;user_id:string;aggregate_id:string;delivery_count:number;
  payload:{message:string;kind:Format;generation:string;version:number;projectId?:string}};

// One export per native sweep. Only a reference is queued, never the answer.
// Reacquire the current message and verify the sequence on every retry.
export async function consumeChatExport(pool:AuthPool,ownerSub:string,externalReadOptions?:ExternalReadOptions){
  if(!exportEnabled()||!ownerSub.trim())return;
  const {rows:[claim]}=await pool.query<Claim>(`WITH candidate AS (
    SELECT o.id FROM outbox o JOIN users u ON u.id=o.user_id AND u.status='ACTIVE'
    JOIN system_controls c ON c.user_id=u.id AND c.dispatch_enabled
    WHERE u.google_issuer=$1 AND u.google_sub=$2 AND o.event_type='ARTIFACT_EXPORT'
      AND o.published_at IS NULL AND o.available_at<=now() AND o.delivery_count<4
      AND (o.claimed_until IS NULL OR o.claimed_until<=now())
    ORDER BY o.available_at,o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED)
    UPDATE outbox o SET delivery_count=delivery_count+1,claimed_until=now()+interval '3 minutes'
    FROM candidate WHERE o.id=candidate.id RETURNING o.id,o.user_id,o.aggregate_id,o.delivery_count,o.payload`,
    [GOOGLE_ISSUER,ownerSub]);
  if(!claim)return;
  const {user_id:user,aggregate_id:id,payload,delivery_count:attempt}=claim;
  try{
    const kind=exportKind.parse(payload.kind);
    const projectId=payload.projectId===undefined?null:z.string().uuid().parse(payload.projectId);
    const {rows:[m]}=await pool.query<Message>(origin,[user,payload.message,projectId]);
    if(!m||m.version!==payload.version||m.generation_id!==payload.generation)throw Error("STALE");
    // Private external reads are currently admitted only in Main Chat.
    // Do not export a project answer carrying legacy or inconsistent consent,
    // or substitute a text-only export when its verifier is unavailable.
    if(m.has_external_read&&(projectId!==null||!externalReadOptions))throw Error("EXPORT_REFERENCE_UNAVAILABLE");
    let text=await readChatExportText(pool,user,m.id,m.generation_id,projectId);
    if(m.has_external_read&&projectId===null&&externalReadOptions){
      const reference=await openExternalReferenceForExport(pool,user,m.task_id,externalReadOptions);
      if(!reference)throw Error("EXPORT_REFERENCE_UNAVAILABLE");
      text+="\n\n---\nReferências externas privadas (reverificadas na exportação)\nAção: "+
        reference.action+"\nSHA-256: "+reference.hash+"\n\n"+reference.text;
    }
    // Recheck the owner, project and exact task/version after reference
    // verification, immediately before producing the private output.
    const current=await pool.query<Message>(origin+` AND m.version=$4 AND m.generation_id=$5 AND EXISTS
      (SELECT 1 FROM system_controls c WHERE c.user_id=m.user_id AND c.dispatch_enabled)`,
      [user,m.id,projectId,m.version,m.generation_id]);
    if(!current.rows.some(row=>row.task_id===m.task_id&&row.has_external_read===m.has_external_read))throw Error("STALE");
    const identity={id,taskRef:m.task_id,name:"AION-"+m.id+"."+kind};
    if(kind==="json")await produceChatJsonExport(pool,user,identity,{messageId:m.id,text},projectId);
    else await produce(pool,user,{...identity,kind,source:"generate",value:exportValue(kind,m.id,text)},projectId);
    await pool.query(`UPDATE outbox SET claimed_until=NULL,published_at=now(),last_error=NULL
      WHERE id=$1 AND user_id=$2 AND delivery_count=$3`,[claim.id,user,attempt]);
  }catch{
    await pool.query(`UPDATE outbox SET claimed_until=NULL,available_at=now()+interval '5 minutes',
      last_error='ARTIFACT_EXPORT_INCOMPLETE' WHERE id=$1 AND user_id=$2 AND delivery_count=$3`,
      [claim.id,user,attempt]);
  }
}
