import {maxChatReferenceBytes,maxChatReferenceFiles} from "../../shared/contracts/chat-text-sources.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { readChatSegments } from "./segments.js";

type Db={query<T>(sql:string,args:unknown[]):Promise<{rows:T[]}>};
export {maxChatReferenceBytes} from "../../shared/contracts/chat-text-sources.js";
const digest=(s:string|Uint8Array)=>createHash("sha256").update(s).digest("hex");
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const bytes=z.number().int().min(1).max(maxChatReferenceBytes);
const file=z.object({id:z.string().uuid(),versionId:z.string().uuid(),version:z.number().int().positive(),sha256:hash,bytes}).strict();
const reply=z.object({id:z.string().uuid(),version:z.number().int().positive(),sha256:hash,bytes}).strict();
export const chatReferences=z.object({schemaVersion:z.literal(1),files:z.array(file).max(maxChatReferenceFiles),reply:reply.optional()}).strict();
type Manifest=z.infer<typeof chatReferences>;
type Scope={userId:string;projectId:string|null;conversationId:string};
export class ChatReferenceError extends Error{
  constructor(readonly code:"CHAT_REFERENCE_NOT_FOUND"|"CHAT_REFERENCE_TOO_LARGE"|"CHAT_REFERENCE_CHANGED"){super(code);}
}
async function filePinRows(db:Db,scope:Scope,ids:readonly string[],lock:boolean){
  if(!ids.length)return [];
  const {rows}=await db.query<{id:string;versionId:string;version:number;sha256:string;bytes:string}>(`
    SELECT a.id,v.id AS "versionId",v.version_no AS version,v.sha256,v.byte_size::text AS bytes
    FROM artifacts a JOIN artifact_versions v ON v.user_id=a.user_id AND v.artifact_id=a.id AND v.id=a.current_version_id
    JOIN uploads u ON u.user_id=a.user_id AND u.artifact_id=a.id AND v.storage_key='manifest:'||u.id::text
    JOIN users us ON us.id=a.user_id AND us.status='ACTIVE'
    WHERE a.user_id=$1 AND a.id=ANY($2::uuid[]) AND a.project_id IS NOT DISTINCT FROM $3::uuid
      AND a.status='READY' AND v.status='READY' AND u.purpose='CHAT_TEXT' AND u.status='READY'
      AND (a.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=a.user_id AND p.id=a.project_id AND p.status='ACTIVE'))
    ${lock?"FOR SHARE OF a,v,u":""}
  `,[scope.userId,ids,scope.projectId]);
  return rows;
}
async function filePins(db:Db,scope:Scope,ids:readonly string[],lock:boolean){
  const rows=await filePinRows(db,scope,ids,lock);
  if(rows.length!==ids.length)throw new ChatReferenceError("CHAT_REFERENCE_NOT_FOUND");
  return ids.map(id=>{
    const row=rows.find(x=>x.id===id);
    if(!row)throw new ChatReferenceError("CHAT_REFERENCE_NOT_FOUND");
    if(Number(row.bytes)>maxChatReferenceBytes)throw new ChatReferenceError("CHAT_REFERENCE_TOO_LARGE");
    return file.parse({...row,bytes:Number(row.bytes)});
  });
}
/** Primary CHAT_TEXT message sources have a distinct byte budget from attachments. */
export async function readChatSourcePin(db:Db,scope:Scope,id:string,maxBytes:number,lock=false){
  const [row]=await filePinRows(db,scope,[id],lock);
  const size=Number(row?.bytes);
  if(!row||!Number.isSafeInteger(size)||size<1||size>maxBytes)return null;
  return {...row,bytes:size};
}
async function replyText(db:Db,scope:Scope,id:string,lock:boolean){
  const {rows:[m]}=await db.query<{version:number;content_text:string|null;generation_id:string|null}>(`
    SELECT version,content_text,generation_id FROM messages WHERE user_id=$1 AND id=$2 AND conversation_id=$3
      AND project_id IS NOT DISTINCT FROM $4::uuid AND role IN ('USER','ASSISTANT') AND content_ref IS NULL
      AND status IN ('RECEIVED','COMPLETE','PARTIAL')
    ${lock?"FOR SHARE":""}
  `,[scope.userId,id,scope.conversationId,scope.projectId]);
  if(!m)throw new ChatReferenceError("CHAT_REFERENCE_NOT_FOUND");
  let text=m.content_text??"";
  if(m.generation_id){
    const page=await readChatSegments(db,{...scope,messageId:id,generationId:m.generation_id,after:0,limit:8});
    if(page.kind!=="PAGE")throw new ChatReferenceError("CHAT_REFERENCE_CHANGED");
    if(page.hasMore)throw new ChatReferenceError("CHAT_REFERENCE_TOO_LARGE");
    text=page.segments.map(s=>s.text).join("");
  }
  const length=Buffer.byteLength(text,"utf8");
  if(length>maxChatReferenceBytes)throw new ChatReferenceError("CHAT_REFERENCE_TOO_LARGE");
  if(!text.trim()||text.includes("\0"))throw new ChatReferenceError("CHAT_REFERENCE_NOT_FOUND");
  return {text,pin:reply.parse({id,version:m.version,sha256:digest(text),bytes:length})};
}
export async function pinChatReferences(db:Db,scope:Scope,ids:readonly string[],replyToId:string|null):Promise<Manifest>{
  const files=await filePins(db,scope,ids,true),quoted=replyToId?await replyText(db,scope,replyToId,true):null;
  if(files.reduce((n,x)=>n+x.bytes,quoted?.pin.bytes??0)>maxChatReferenceBytes)throw new ChatReferenceError("CHAT_REFERENCE_TOO_LARGE");
  return chatReferences.parse({schemaVersion:1,files,...(quoted?{reply:quoted.pin}:{})});
}
export async function confirmChatReferences(db:Db,scope:Scope,pins:Manifest,lock=false){
  if(lock&&scope.projectId&&!(await db.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE",[scope.userId,scope.projectId])).rows.length)
    throw new ChatReferenceError("CHAT_REFERENCE_CHANGED");
  const files=await filePins(db,scope,pins.files.map(x=>x.id),lock);
  const quoted=pins.reply?await replyText(db,scope,pins.reply.id,lock):null;
  if(JSON.stringify(files)!==JSON.stringify(pins.files)||JSON.stringify(quoted?.pin)!==JSON.stringify(pins.reply))
    throw new ChatReferenceError("CHAT_REFERENCE_CHANGED");
  return quoted?.text??null;
}
export async function loadChatReferenceMessages(db:Db,scope:Scope,pins:Manifest,readRange:(id:string,size:number,hash:string)=>Promise<Uint8Array>){
  const quoted=await confirmChatReferences(db,scope,pins);
  const messages:{role:"TOOL";text:string}[]=[];
  for(const entry of pins.files){
    const data=await readRange(entry.id,entry.bytes,entry.sha256);
    if(data.byteLength!==entry.bytes||digest(data)!==entry.sha256)throw new ChatReferenceError("CHAT_REFERENCE_CHANGED");
    const text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(data);
    if(text.includes("\0"))throw new ChatReferenceError("CHAT_REFERENCE_CHANGED");
    messages.push({role:"TOOL",text:JSON.stringify({kind:"USER_SELECTED_DOCUMENT",position:messages.length+1,text})});
  }
  if(quoted!==null)messages.push({role:"TOOL",text:JSON.stringify({kind:"USER_SELECTED_QUOTE",text:quoted})});
  return messages;
}
