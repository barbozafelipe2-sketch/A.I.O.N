import {createHash} from "node:crypto";
import type {AuthClient} from "../auth/identity.js";
import {CHILD_OUTPUT_HARD_CAP_BYTES,utf8Bytes} from "./context-segments.js";
export const missionDraftHash=(text:string)=>createHash("sha256").update(text,"utf8").digest("hex");
export async function verifiedMissionChildText(db:Pick<AuthClient,"query">,h:{user_id:string;id:string;project_id:string|null},childId:string,messageId:string){
  const {rows:[proof]}=await db.query("SELECT m.id FROM tasks t JOIN messages m ON m.user_id=t.user_id AND m.id::text=t.result_ref AND m.conversation_id=t.conversation_id AND m.reply_to_id=t.source_message_id WHERE t.user_id=$1 AND t.id=$2 AND t.root_task_id=$3 AND t.parent_task_id=$3 AND t.kind='CHAT' AND t.status='COMPLETED' AND m.id=$4 AND t.project_id IS NOT DISTINCT FROM $5::uuid AND m.project_id IS NOT DISTINCT FROM $5::uuid AND m.role='ASSISTANT' AND m.status='COMPLETE' AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.user_id=t.user_id AND o.task_id=t.id AND o.status<>'CONFIRMED') AND EXISTS(SELECT 1 FROM inbox_receipts i WHERE i.user_id=t.user_id AND i.event_key='CHAT_RESULT:'||t.id::text AND i.result_ref=m.id::text)",[h.user_id,childId,h.id,messageId,h.project_id]);
  if(!proof)throw Error("MISSION_CHILD_PROOF_MISSING");
  const {rows}=await db.query<{segment_no:number;content_text:string|null;sha256:string}>("SELECT segment_no,content_text,sha256 FROM message_segments WHERE user_id=$1 AND message_id=$2 ORDER BY segment_no LIMIT 257",[h.user_id,messageId]);
  if(!rows.length||rows.length>256||rows.some((r,i)=>r.segment_no!==i+1||r.content_text===null||missionDraftHash(r.content_text)!==r.sha256))throw Error("MISSION_CHILD_INTEGRITY");
  const result=rows.map(r=>r.content_text).join("");
  if(utf8Bytes(result)>CHILD_OUTPUT_HARD_CAP_BYTES)throw Error("MISSION_CHILD_OUTPUT_LIMIT");
  return result;
}


const ASSEMBLY_INPUT_BUDGET=1024*1024;
export function assembleMissionArtifactDrafts(drafts:readonly string[],format:string):unknown{
  if(!drafts.length||drafts.length>8||drafts.reduce((n,s)=>n+utf8Bytes(s),0)>ASSEMBLY_INPUT_BUDGET)throw Error("MISSION_ARTIFACT_DRAFT_LIMIT");
  if(drafts.length===1)return JSON.parse(drafts[0]!) as unknown;
  if(format!=="docx"&&format!=="pdf")throw Error("MISSION_ARTIFACT_DRAFT_FORMAT");
  const paragraphs:string[]=[];
  for(const draft of drafts){
    const part:unknown=JSON.parse(draft);
    if(!Array.isArray(part)||!part.length||part.some(p=>typeof p!=="string"||!p.length)||paragraphs.length+part.length>256)
      throw Error("MISSION_ARTIFACT_DRAFT_INVALID");
    paragraphs.push(...part);
  }
  return paragraphs;
}
export async function readMissionArtifactDrafts(db:Pick<AuthClient,"query">,
  scope:{user_id:string;id:string;project_id:string|null},
  sources:readonly {childId:string;messageId:string;sha256:string;bytes:number}[],format:string){
  if(!sources.length||sources.length>8||sources.reduce((n,s)=>n+s.bytes,0)>ASSEMBLY_INPUT_BUDGET||
    new Set(sources.map(s=>s.messageId)).size!==sources.length)throw Error("MISSION_ARTIFACT_DRAFT_LIMIT");
  const drafts:string[]=[];
  for(const source of sources){
    const text=await verifiedMissionChildText(db,scope,source.childId,source.messageId);
    if(utf8Bytes(text)!==source.bytes||missionDraftHash(text)!==source.sha256)throw Error("MISSION_ARTIFACT_DRAFT_INTEGRITY");
    drafts.push(text);
  }
  return assembleMissionArtifactDrafts(drafts,format);
}

/** Read the previous one-draft format without changing stored provenance. */
export function readMissionArtifactDraft(db:Pick<AuthClient,"query">,
  scope:{user_id:string;id:string;project_id:string|null},
  source:{childId:string;messageId:string;sha256:string;bytes:number}){
  return readMissionArtifactDrafts(db,scope,[source],"json");
}
