import {readAccountChatReset} from "./account-chat-reset.js";
import {plainChatLaneVersion} from "../queue/plain-chat-lane.js";
import {validStoredTextQuestion} from "../../shared/contracts/chat-text-sources.js";
import {pinChatModel,type PinnedChatModel} from "../../shared/contracts/chat-model-selection.js";
import {accountChatTransportVersion} from "../queue/chat-wake-routing.js";
import {chatReferences} from "./references.js";
import {createHash} from "node:crypto";
import {z} from "zod";
import type {AuthPool} from "../auth/identity.js";
import {appendConversationEvent,lockConversation} from "./events.js";
import {accountTextManifestSql,projectTextManifestSql} from "../storage/uploads.js";
import {invalidateSummariesForMessage} from "../memory/consolidation.js";

const uuid=z.string().uuid().transform(s=>s.toLowerCase());
const base={clientMessageId:uuid,expectedVersion:z.number().int().positive().max(2147483647),modelMode:z.string().max(16).optional()};
const editSchema=z.object({...base,text:z.string().refine(s=>Boolean(s.trim())&&!s.includes(String.fromCharCode(0))).optional(),contentRef:uuid.optional()}).strict().refine(x=>(x.text===undefined)!==(x.contentRef===undefined));
const regenerateSchema=z.object(base).strict();
type Action="EDIT"|"REGENERATE";
class RevisionError extends Error{constructor(readonly status:number,readonly code:string){super(code);}}
type RequestData={clientMessageId:string;expectedVersion:number;text?:string;contentRef?:string;modelMode?:string};
type Receipt={messageId:string;taskId:string;seq:number;status:"QUEUED";acceptedAt:string;action:Action;revisionOfId:string;selectedModel?:PinnedChatModel};
type Source={id:string;seq:number;role:string;status:string;version:number;reply_to_id:string|null;content_text:string|null;content_ref:string|null};
const response=(data:object,status:number)=>Response.json(data,{status,headers:{"cache-control":"no-store"}});
async function body(req:Request){
  if(req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()!=="application/json")throw new RevisionError(415,"EXPECTED_JSON");
  const reader=req.body?.getReader();if(!reader)throw new RevisionError(400,"INVALID_REVISION");
  const decoder=new TextDecoder("utf-8",{fatal:true});let raw="",bytes=0;
  try{for(;;){const r=await reader.read();if(r.done)break;bytes+=r.value.byteLength;if(bytes>24000){await reader.cancel().catch(()=>undefined);throw new RevisionError(413,"USE_UPLOAD_OR_PARTS");}raw+=decoder.decode(r.value,{stream:true});}return JSON.parse(raw+decoder.decode()) as unknown;}
  catch(e){if(e instanceof RevisionError)throw e;throw new RevisionError(400,"INVALID_REVISION");}
  finally{reader.releaseLock();}
}
const terminal="('COMPLETED','PARTIAL','BLOCKED','FAILED','CANCELLED')";
/** An immutable revision is a new request. It never mutates old messages
 * or replays previous operations. The conversation lock serializes edits,
 * regenerations and normal admission; replay is checked before staleness. */
export function makeChatRevision(deps:{pool:AuthPool;nativeAccountChat?:boolean;allowStoredText?:boolean;allowProjectChat?:boolean;expectedProjectId?:string|null;selectedModelAvailable?(model:PinnedChatModel,projectId:string|null):string|null;checkNew?(db:Pick<AuthPool,"query">,projectId:string|null):Promise<string|null>;authenticate(req:Request):Promise<{userId:string;csrfValid:boolean}|null>}){
  return async(req:Request,targetId:string,action:Action)=>{
    if(req.method!=="POST")return response({code:"METHOD_NOT_ALLOWED"},405);
    try{
      const principal=await deps.authenticate(req);if(!principal)return response({code:"UNAUTHENTICATED"},401);
      if(!principal.csrfValid)return response({code:"FORBIDDEN"},403);
      if(!uuid.safeParse(targetId).success)return response({code:"NOT_FOUND"},404);
      targetId=targetId.toLowerCase();
      const raw=await body(req),parsed=(action==="EDIT"?editSchema:regenerateSchema).safeParse(raw);
      if(!parsed.success)throw new RevisionError(400,"INVALID_REVISION");
      const data:RequestData=parsed.data,userId=principal.userId;
      const model=pinChatModel(data.modelMode);
      if(data.modelMode!==undefined&&!model)throw new RevisionError(400,"INVALID_CHAT_MODEL");
      const route=action==="EDIT"?"POST /api/v1/chat/revisions":"POST /api/v1/chat/regenerate";
      const hash=createHash("sha256").update(JSON.stringify([action,targetId,data.expectedVersion,data.text??null,data.contentRef??null,...(model?[{selectedModel:model}]:[])])).digest("hex");
      const db=await deps.pool.connect();
      try{
        await db.query("BEGIN");
        // The revision inherits the target message's scope (Fase 03): a
        // project message is revised inside its project, a Main message in
        // Main Chat. The scope is derived from the stored message, never
        // from the request, so a revision can never cross scopes.
        const {rows:[scope]}=await db.query<{conversation_id:string;project_id:string|null}>("SELECT m.conversation_id,m.project_id FROM messages m JOIN conversations c ON c.user_id=m.user_id AND c.id=m.conversation_id WHERE m.user_id=$1 AND m.id=$2 AND c.kind='MAIN'",[userId,targetId]);
        if(!scope||!await lockConversation(db,userId,scope.conversation_id))throw new RevisionError(404,"MESSAGE_NOT_FOUND");
        const conversationId=scope.conversation_id,projectId=scope.project_id;
        if(deps.expectedProjectId!==undefined&&projectId!==deps.expectedProjectId)throw new RevisionError(404,"MESSAGE_NOT_FOUND");
        if(projectId){
          const {rows:[project]}=await db.query<{id:string}>("SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE",[userId,projectId]);
          if(!project)throw new RevisionError(404,"MESSAGE_NOT_FOUND");
        }
        const {rows:[prior]}=await db.query<{payload_hash:string;response_ref:string|null}>("SELECT payload_hash,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3",[userId,route,data.clientMessageId]);
        if(prior){
          if(prior.payload_hash!==hash)throw new RevisionError(409,"IDEMPOTENCY_CONFLICT");
          if(!prior.response_ref)throw Error("REVISION_RECEIPT_MISSING");
          await db.query("COMMIT");return Response.json(JSON.parse(prior.response_ref) as Receipt,{status:202,headers:{"cache-control":"no-store","x-aion-internal-replay":"1"}});
        }
        if(deps.selectedModelAvailable&&!model)throw new RevisionError(422,"CHAT_MODEL_REQUIRED");
        const modelRouteVersion=model?deps.selectedModelAvailable?.(model,projectId):null;
        if(model&&!modelRouteVersion)throw new RevisionError(503,"CHAT_MODEL_UNAVAILABLE");
        if(projectId&&deps.allowProjectChat===false)throw new RevisionError(503,"PROJECT_CHAT_NOT_ENABLED");
        const unavailable=await deps.checkNew?.(db,projectId);
        if(unavailable)throw new RevisionError(503,unavailable);
        if(data.contentRef&&!deps.allowStoredText)throw new RevisionError(422,"REFERENCES_NOT_SUPPORTED");
        const {rows:[target]}=await db.query<Source>("SELECT id,seq,role,status,version,reply_to_id,content_text,content_ref FROM messages WHERE user_id=$1 AND conversation_id=$2 AND project_id IS NOT DISTINCT FROM $4 AND id=$3 FOR UPDATE",[userId,conversationId,targetId,projectId]);
        if(!target||target.role!==(action==="EDIT"?"USER":"ASSISTANT"))throw new RevisionError(404,"MESSAGE_NOT_FOUND");
        if(target.version!==data.expectedVersion)throw new RevisionError(409,"REVISION_VERSION_CHANGED");
        const {rows:[superseded]}=await db.query("SELECT id FROM messages WHERE user_id=$1 AND conversation_id=$2 AND project_id IS NOT DISTINCT FROM $4 AND revision_of_id=$3 LIMIT 1",[userId,conversationId,targetId,projectId]);
        if(superseded)throw new RevisionError(409,"REVISION_SUPERSEDED");
        let source=target;
        if(action==="REGENERATE"){
          if(!target.reply_to_id||!["COMPLETE","PARTIAL"].includes(target.status))throw new RevisionError(409,"RESPONSE_NOT_FINAL");
          const {rows:[prompt]}=await db.query<Source>("SELECT id,seq,role,status,version,reply_to_id,content_text,content_ref FROM messages WHERE user_id=$1 AND conversation_id=$2 AND project_id IS NOT DISTINCT FROM $4 AND id=$3 AND role='USER'",[userId,conversationId,target.reply_to_id,projectId]);
          if(!prompt)throw new RevisionError(404,"SOURCE_NOT_FOUND");
          source=prompt;
          const {rows:[completed]}=await db.query("SELECT id FROM tasks WHERE user_id=$1 AND conversation_id=$2 AND source_message_id=$3 AND result_ref=$4 AND kind='CHAT' AND project_id IS NOT DISTINCT FROM $5 AND status IN ('COMPLETED','PARTIAL')",[userId,conversationId,source.id,targetId,projectId]);
          if(!completed)throw new RevisionError(409,"RESPONSE_NOT_FINAL");
        }
        const resetAfter=projectId?0:await readAccountChatReset(db,userId,conversationId);
        if(resetAfter&&source.seq<=resetAfter)throw new RevisionError(404,"SOURCE_NOT_FOUND");
        const {rows:[newPrompt]}=await db.query("SELECT id FROM messages WHERE user_id=$1 AND conversation_id=$2 AND project_id IS NOT DISTINCT FROM $4 AND revision_of_id=$3 LIMIT 1",[userId,conversationId,source.id,projectId]);
        if(newPrompt)throw new RevisionError(409,"SOURCE_SUPERSEDED");
        const {rows:[active]}=await db.query("SELECT id FROM tasks WHERE user_id=$1 AND conversation_id=$2 AND source_message_id=$3 AND kind='CHAT' AND project_id IS NOT DISTINCT FROM $4 AND status NOT IN "+terminal+" LIMIT 1",[userId,conversationId,source.id,projectId]);
        if(active)throw new RevisionError(409,"SOURCE_TASK_ACTIVE");
        const {rows:[original]}=await db.query<{history_before:number|null;references:unknown;stored_text_question?:string|null}>("SELECT (acceptance->>'historyBeforeSeq')::int AS history_before,acceptance->'chatReferences' AS references,acceptance->>'storedTextQuestion' AS stored_text_question FROM tasks WHERE user_id=$1 AND conversation_id=$2 AND source_message_id=$3 AND kind='CHAT' AND project_id IS NOT DISTINCT FROM $4 ORDER BY created_at,id LIMIT 1",[userId,conversationId,source.id,projectId]);
        if(!original)throw new RevisionError(409,"SOURCE_TASK_MISSING");
        const references=original.references==null?null:chatReferences.safeParse(original.references);
        if(references&&(!references.success||!deps.allowStoredText||data.contentRef))throw new RevisionError(422,"REFERENCES_NOT_SUPPORTED");
        const storedTextQuestion=action==="REGENERATE"?original.stored_text_question:null;
        if(storedTextQuestion!=null&&(!source.content_ref||projectId||!validStoredTextQuestion(storedTextQuestion)))
          throw new RevisionError(409,"INVALID_STORED_TEXT_QUESTION");
        const historyBeforeSeq=original.history_before??source.seq;
        if(!Number.isSafeInteger(historyBeforeSeq)||historyBeforeSeq<1||historyBeforeSeq>source.seq)throw Error("REVISION_SCOPE_INVALID");
        let messageId=source.id,seq=source.seq;
        if(action==="EDIT"){
          if(data.contentRef){
            // Same scope discipline as admission: the replacement file must
            // live in the revision's own scope (project or Main account).
            const {rows:[owned]}=projectId
              ?await db.query(projectTextManifestSql,[userId,data.contentRef,projectId])
              :await db.query(accountTextManifestSql,[userId,data.contentRef]);
            if(!owned)throw new RevisionError(404,"CONTENT_NOT_FOUND");
          }
          const {rows:[used]}=await db.query("SELECT id FROM messages WHERE user_id=$1 AND client_message_id=$2",[userId,data.clientMessageId]);
          if(used)throw new RevisionError(409,"IDEMPOTENCY_CONFLICT");
          const {rows:[m]}=await db.query<{id:string;seq:number}>(`
            INSERT INTO messages(user_id,conversation_id,client_message_id,role,content_text,content_ref,revision_of_id,project_id,status,seq,reply_to_id)
            SELECT $1,$2,$3,'USER',$4,$5,$6,$7,'RECEIVED',COALESCE(MAX(seq),0)+1,$8 FROM messages WHERE user_id=$1 AND conversation_id=$2 RETURNING id,seq
          `,[userId,conversationId,data.clientMessageId,data.text??null,data.contentRef??null,targetId,projectId,source.reply_to_id]);
          if(!m)throw Error("REVISION_MESSAGE_MISSING");
          messageId=m.id;seq=m.seq;
          // A correction supersedes the old text everywhere it was used:
          // consolidation summaries built over the target stop being valid
          // in this same transaction (Fase 03 consolidation discipline).
          await invalidateSummariesForMessage(db,userId,targetId);
          await appendConversationEvent(db,{userId,conversationId,eventType:"MESSAGE_RECEIVED",entityId:messageId,entityVersion:1});
        }else if(source.content_ref&&!deps.allowStoredText)throw new RevisionError(422,"REFERENCES_NOT_SUPPORTED");
        const snapshot={schemaVersion:1,...(storedTextQuestion?{storedTextQuestion}:{}),conversationId,throughSeq:seq,historyBeforeSeq,...(resetAfter?{accountChatResetAfter:resetAfter,...(!source.content_ref&&!data.contentRef?{chatLaneVersion:plainChatLaneVersion}:{})}:{}),revisionAction:action,revisionTargetId:targetId,
          ...(model?{selectedModel:model,modelRouteVersion}:{}),          ...(projectId?{projectId}:{}),...(deps.nativeAccountChat&&!projectId?{chatWakeTransport:accountChatTransportVersion}:{}),...(references?.data?{chatReferences:references.data}:{}),
          ...(action==="REGENERATE"?{revisionOfResponseId:targetId}:{})};
        const {rows:[task]}=await db.query<{id:string;created_at:Date}>("INSERT INTO tasks(user_id,conversation_id,project_id,kind,title,objective,acceptance,authorized_scope,status,source_message_id,request_hash) VALUES($1,$2,$3,'CHAT',$4,'Answer accepted revision',$5::jsonb,$6::jsonb,'QUEUED',$7,$8) RETURNING id,created_at",[userId,conversationId,projectId,action==="EDIT"?"Edited prompt response":"Regenerate response",JSON.stringify(snapshot),projectId?JSON.stringify({kind:"AION_PROJECT_CHAT_V1",projectId}):null,messageId,hash]);
        if(!task)throw Error("REVISION_TASK_MISSING");
        const receipt:Receipt={messageId,taskId:task.id,seq,status:"QUEUED",acceptedAt:task.created_at.toISOString(),action,revisionOfId:targetId,...(model?{selectedModel:model}:{})};
        await db.query("INSERT INTO outbox(user_id,event_type,aggregate_id,event_key,payload) VALUES($1,'CHAT_ACCEPTED',$2,$3,$4::jsonb)",[userId,task.id,"CHAT_ACCEPTED:"+task.id,JSON.stringify({...receipt,conversationId})]);
        await appendConversationEvent(db,{userId,conversationId,eventType:"TASK_QUEUED",entityId:task.id,entityVersion:1});
        await db.query("INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,response_ref,status) VALUES($1,$2,$3,$4,$5,'COMPLETE')",[userId,route,data.clientMessageId,hash,JSON.stringify(receipt)]);
        await db.query("COMMIT");return response(receipt,202);
      }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
    }catch(e){return e instanceof RevisionError?response({code:e.code},e.status):response({code:"REVISION_UNAVAILABLE"},503);}
  };
}
