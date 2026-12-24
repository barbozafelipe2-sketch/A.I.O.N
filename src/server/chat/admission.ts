import {readAccountChatReset} from "./account-chat-reset.js";
import {validStoredTextQuestion} from "../../shared/contracts/chat-text-sources.js";
import {unsafeLookup,unsafePublicResearch} from "./public-context.js";
import {documentMissionEnabled,requestsDocument} from "./document-mission.js";
import {contextualDocumentAdmissionEnabled} from "./mission-capabilities.js";
import {accountChatTransportVersion} from "../queue/chat-wake-routing.js";
import {publicPageFromMessage} from "../../shared/contracts/public-page.js";
import {chatRepositoryRead} from "../../shared/contracts/github-audit.js";
import {googleDocumentFromMessage} from "../../shared/contracts/google-document-link.js";
import {plainChatLaneVersion} from "../queue/plain-chat-lane.js";
import {accountTextManifestSql, projectTextManifestSql} from "../storage/uploads.js";
import { ChatReferenceError, pinChatReferences } from "./references.js";
import { appendConversationEvent } from "./events.js";
import { createHash } from "node:crypto";
import {approvedReadChain,chatReadIsNativeSource,externalReadConsent,explicitNativeSearchGrant,nativeSearchGrant,readNativeSearchAnchor,storedExternalConsent} from "../queue/approved-external-read.js";
import {assertPublicSearchQuery} from "../../shared/contracts/public-search-tool.js";

import { pinChatModel, type PinnedChatModel } from "../../shared/contracts/chat-model-selection.js";

interface DbClient {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  release(): void;
}
interface AdmissionDependencies {
  plainChatLane?: boolean;
  nativeAccountChat?: boolean;
  pool: { connect(): Promise<DbClient> };
  allowFileSources?:boolean;
  allowStoredText?: boolean;
  externalReadSession?:{id:string;expiresAt:number;nativeSourcesOnly?:boolean;allowPublicPage?:boolean;allowGitHub?:boolean;allowGoogleDocs?:boolean};
  nativeSearchSession?:{id:string;expiresAt:number};
  chatMissionSession?:{id:string;expiresAt:number};
  allowProjectChat?:boolean;
  expectedProjectId?:string|null;
  checkNew?(db:DbClient,projectId:string|null):Promise<string|null>;
  /** Install only when the matching worker resolves pinned choices before dispatch. */
  selectedModelAvailable?(model:PinnedChatModel,projectId:string|null):string|null;
  authenticate(request: Request): Promise<{ userId: string; csrfValid: boolean } | null>;
}
interface Receipt {
  messageId: string;
  taskId: string;
  seq: number;
  status: "QUEUED";
  acceptedAt: string;
  /** Present only for project-scoped admissions (Fase 03). Main Chat
   *  receipts keep the original shape byte for byte. */
  projectId?: string;
  selectedModel?: PinnedChatModel;
}

const route = "POST /api/v1/chat/messages";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const allowed = new Set(["text", "clientMessageId", "attachmentIds", "contentRef", "projectId", "replyToId", "externalRead", "publicSearch", "modelMode", "storedTextQuestion"]);

class AdmissionError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

async function readRequest(request: Request, urlProject?:string|null) {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new AdmissionError(415, "EXPECTED_JSON");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new AdmissionError(400, "INVALID_MESSAGE");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let raw = "";
  let size = 0;
  let body: unknown;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 24_000) {
        await reader.cancel().catch(() => undefined);
        throw new AdmissionError(413, "USE_UPLOAD_OR_PARTS");
      }
      raw += decoder.decode(chunk.value, { stream: true });
    }
    body = JSON.parse(raw + decoder.decode()) as unknown;
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
    throw new AdmissionError(400, "INVALID_MESSAGE");
  } finally {
    reader.releaseLock();
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new AdmissionError(400, "INVALID_MESSAGE");
  const value = body as Record<string, unknown>;
  if (Object.keys(value).some(key => !allowed.has(key)) ||
      typeof value.clientMessageId !== "string" || !uuid.test(value.clientMessageId)) {
    throw new AdmissionError(400, "INVALID_MESSAGE");
  }
  const model=pinChatModel(value.modelMode);
  if(value.modelMode!==undefined&&!model)throw new AdmissionError(400,"INVALID_CHAT_MODEL");
  const rawFiles=value.attachmentIds===undefined?[]:value.attachmentIds;
  const rawReply=value.replyToId;
  if((value.contentRef!==undefined&&(typeof value.contentRef!=="string"||!uuid.test(value.contentRef)))||
     !Array.isArray(rawFiles)||rawFiles.length>4||rawFiles.some(id=>typeof id!=="string"||!uuid.test(id))||
     (rawReply!==undefined&&(typeof rawReply!=="string"||!uuid.test(rawReply)))||
     ((rawFiles.length>0||rawReply!==undefined)&&value.contentRef!==undefined))
    throw new AdmissionError(422,"REFERENCES_NOT_SUPPORTED");
  const files=(rawFiles as string[]).map(id=>id.toLowerCase());
  if(new Set(files).size!==files.length)throw new AdmissionError(422,"REFERENCES_NOT_SUPPORTED");
  const replyToId=typeof rawReply==="string"?rawReply.toLowerCase():null;
  // Project scope (Fase 03): an optional projectId binds the turn to one
  // project owned by the caller. A malformed id is a bad request; a
  // well-formed id that is not an owned ACTIVE project is resolved inside
  // the admission transaction and answered as NOT_FOUND, so the existence
  // of other accounts' projects is never revealed and the turn never
  // silently falls back to Main Chat.
  if (value.projectId !== undefined && (typeof value.projectId !== "string" || !uuid.test(value.projectId))) {
    throw new AdmissionError(400, "INVALID_MESSAGE");
  }
  const bodyProject=typeof value.projectId==="string"?value.projectId.toLowerCase():undefined;
  if(urlProject!==undefined&&bodyProject!==undefined&&bodyProject!==urlProject)
    throw new AdmissionError(422,"PROJECT_SCOPE_MISMATCH");
  const projectId=urlProject??bodyProject??null;
  const contentRef = typeof value.contentRef === "string" ? value.contentRef.toLowerCase() : null;
  if (contentRef ? value.text !== undefined : (typeof value.text !== "string" || !value.text.trim() || value.text.includes(String.fromCharCode(0)))) {
    throw new AdmissionError(400, "INVALID_MESSAGE");
  }
  const storedTextQuestion=value.storedTextQuestion===undefined?null:value.storedTextQuestion;
  if(value.storedTextQuestion!==undefined&&(!contentRef||projectId||!validStoredTextQuestion(storedTextQuestion)))
    throw new AdmissionError(400,"INVALID_STORED_TEXT_QUESTION");
  const external=value.externalRead===undefined?null:externalReadConsent.safeParse(value.externalRead);
  if(external&&(!external.success||!approvedReadChain(external.data)))throw new AdmissionError(400,"INVALID_EXTERNAL_READ");
  if(external&&(projectId||contentRef||files.length||replyToId))throw new AdmissionError(422,"EXTERNAL_READ_MAIN_ONLY");
  let publicSearchQuery:string|null=null;
  if(value.publicSearch!==undefined){
    const consent=value.publicSearch;
    if(!consent||typeof consent!=="object"||Array.isArray(consent))
      throw new AdmissionError(400,"INVALID_PUBLIC_SEARCH_CONSENT");
    const record=consent as Record<string,unknown>;
    if(Object.keys(record).length!==2||record.confirmPublic!==true)
      throw new AdmissionError(400,"INVALID_PUBLIC_SEARCH_CONSENT");
    const checked=assertPublicSearchQuery(record.query);
    if(!checked.ok)throw new AdmissionError(400,"NOT_PUBLIC_QUERY");
    if(projectId||contentRef||external||(!files.length&&!replyToId))
      throw new AdmissionError(422,"PUBLIC_SEARCH_REFERENCE_SCOPE_UNSUPPORTED");
    publicSearchQuery=checked.query;
  }
  return { clientMessageId: value.clientMessageId.toLowerCase(), text: typeof value.text === "string" ? value.text : null, contentRef, projectId,files,replyToId,externalRead:external?.data??null,publicSearchQuery,model,storedTextQuestion:typeof storedTextQuestion==="string"?storedTextQuestion:null };
}

async function accept(client: DbClient, userId: string, input: Awaited<ReturnType<typeof readRequest>>, deps:AdmissionDependencies): Promise<{receipt:Receipt;replayed:boolean}> {
  const {externalReadSession:externalSession}=deps;
  const { clientMessageId, text, contentRef, projectId } = input;
  // The projectId occupies the fourth hash slot: for Main Chat it is null,
  // so Main payload hashes are identical to the pre-project contract.
  const hash = createHash("sha256").update(JSON.stringify([text,input.files,contentRef,projectId,input.externalRead,...(input.replyToId?[input.replyToId]:[]),...(input.publicSearchQuery?[{publicSearchQuery:input.publicSearchQuery}]:[]),...(input.model?[{selectedModel:input.model}]:[]),...(input.storedTextQuestion?[{storedTextQuestion:input.storedTextQuestion}]:[])])).digest("hex");
  await client.query("BEGIN");
  try {
    await client.query(`
      INSERT INTO conversations(user_id, kind) VALUES ($1,'MAIN')
      ON CONFLICT (user_id) WHERE kind = 'MAIN' DO NOTHING
    `, [userId]);
    const { rows: [conversation] } = await client.query<{ id: string }>(`
      SELECT id FROM conversations WHERE user_id=$1 AND kind='MAIN' FOR UPDATE
    `, [userId]);
    if (!conversation) throw new Error("Missing main conversation");
    if (projectId) {
      // Transactional lifecycle check: the project must belong to the
      // caller and be ACTIVE in this same snapshot. Anything else is a
      // plain NOT_FOUND — archived, foreign and invented ids are
      // indistinguishable from outside.
      const { rows: [project] } = await client.query<{ id: string }>(`
        SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE
      `, [userId, projectId]);
      if (!project) throw new AdmissionError(404, "PROJECT_NOT_FOUND");
    }
    const { rows: [previous] } = await client.query<{ payload_hash: string; response_ref: string | null }>(`
      SELECT payload_hash, response_ref FROM api_idempotency
      WHERE user_id=$1 AND route_key=$2 AND request_id=$3
    `, [userId, route, clientMessageId]);
    if (previous) {
      if (previous.payload_hash !== hash) throw new AdmissionError(409, "IDEMPOTENCY_CONFLICT");
      if (!previous.response_ref) throw new Error("Missing admission receipt");
      const receipt = JSON.parse(previous.response_ref) as Receipt;
      await client.query("COMMIT");
      return {receipt,replayed:true};
    }
    // Replays need the same authenticated scope and payload, not permission
    // to create another task. Apply current rollout/dispatch gates only now.
    if(projectId&&deps.allowProjectChat===false)throw new AdmissionError(503,"PROJECT_CHAT_NOT_ENABLED");
    if(deps.selectedModelAvailable&&!input.model)throw new AdmissionError(422,"CHAT_MODEL_REQUIRED");
    const modelRouteVersion=input.model?deps.selectedModelAvailable?.(input.model,projectId):null;
    if(input.model&&!modelRouteVersion)
      throw new AdmissionError(503,"CHAT_MODEL_UNAVAILABLE");
    const unavailable=await deps.checkNew?.(client,projectId);
    if(unavailable)throw new AdmissionError(503,unavailable);
    if((!deps.allowStoredText&&(contentRef||input.replyToId||(input.files.length&&!deps.allowFileSources)))||
      (projectId&&input.files.length&&!deps.allowFileSources))throw new AdmissionError(422,"REFERENCES_NOT_SUPPORTED");
    if(input.externalRead&&(!externalSession||externalSession.expiresAt<=Date.now()||
      (externalSession.nativeSourcesOnly&&!chatReadIsNativeSource(input.externalRead.input.action))||
      (input.externalRead.input.action==="web.publicPage"&&!externalSession.allowPublicPage)))
      throw new AdmissionError(403,"EXTERNAL_READ_APPROVAL_REQUIRED");
    const searchSession=deps.nativeSearchSession;
    const explicitGrant=input.publicSearchQuery&&searchSession?explicitNativeSearchGrant(input.publicSearchQuery,searchSession):null;
    if(input.publicSearchQuery&&!explicitGrant)throw new AdmissionError(403,"PUBLIC_SEARCH_APPROVAL_REQUIRED");
    const externalInput=input.externalRead?.input;
    if(externalInput&&(externalInput.action==="github.publicSnapshot"||externalInput.action==="github.repositorySnapshot")){
      const repository=chatRepositoryRead(text??"");
      if(!repository||repository.repo.toLowerCase()!==externalInput.repo.toLowerCase()||
        JSON.stringify(repository.file??null)!==JSON.stringify(externalInput.file??null)||
        (repository.dispatchMode==="ON_REQUEST"&&input.externalRead?.dispatchMode!=="ON_REQUEST"))
        throw new AdmissionError(400,"INVALID_MESSAGE");
    }
    if(externalInput?.action==="web.publicPage"&&(publicPageFromMessage(text??"")!==externalInput.url||
      input.externalRead?.dispatchMode!=="ON_REQUEST"))throw new AdmissionError(400,"INVALID_MESSAGE");
    if (contentRef) {
      // The stored-text manifest must match the admission scope exactly:
      // project turns resolve only files filed under that project, Main
      // turns only unscoped account files. The scopes never substitute.
      const { rows: [owned] } = projectId
        ? await client.query(projectTextManifestSql, [userId, contentRef, projectId])
        : await client.query(accountTextManifestSql, [userId, contentRef]);
      if (!owned) throw new AdmissionError(404, "CONTENT_NOT_FOUND");
    }
    const resetAfter=projectId?0:await readAccountChatReset(client,userId,conversation.id);
    if(resetAfter&&input.replyToId){
      const {rows:[active]}=await client.query(`SELECT 1 FROM messages m WHERE m.user_id=$1
        AND m.conversation_id=$2 AND m.id=$3 AND m.project_id IS NULL AND m.seq>$4
        AND NOT EXISTS(SELECT 1 FROM messages src WHERE src.user_id=m.user_id AND src.conversation_id=m.conversation_id
          AND src.id=m.reply_to_id AND src.seq<=$4)`,[userId,conversation.id,input.replyToId,resetAfter]);
      if(!active)throw new AdmissionError(404,"MESSAGE_NOT_FOUND");
    }
    const references=input.files.length||input.replyToId?
      await pinChatReferences(client,{userId,projectId,conversationId:conversation.id},input.files,input.replyToId):null;
    const { rows: [message] } = await client.query<{ id: string; seq: number; created_at: Date }>(`
      INSERT INTO messages(user_id,conversation_id,client_message_id,role,content_text,content_ref,project_id,status,seq,reply_to_id)
      SELECT $1,$2,$3,'USER',$4,$5,$6,'RECEIVED',COALESCE(MAX(seq),0)+1,$7
      FROM messages WHERE user_id=$1 AND conversation_id=$2
      RETURNING id,seq,created_at
    `, [userId, conversation.id, clientMessageId, text, contentRef, projectId,input.replyToId]);
    if (!message) throw new Error("Missing message");
    const documentMission=!contextualDocumentAdmissionEnabled(deps.chatMissionSession)&&
      !projectId&&!references&&!input.externalRead&&text&&documentMissionEnabled()&&requestsDocument(text);
    const searchAnchor=!explicitGrant&&searchSession&&text&&!unsafePublicResearch(text)&&!projectId&&!contentRef&&!references&&!input.externalRead&&!documentMission
      ?await readNativeSearchAnchor(client,{userId,conversationId:conversation.id,beforeSeq:message.seq,afterSeq:resetAfter,sessionId:searchSession.id}):null;
    const webGrant=explicitGrant??(searchSession&&text&&!projectId&&!contentRef&&!references&&!input.externalRead&&!documentMission
      ?nativeSearchGrant(text,searchSession,searchAnchor?.taskId):null);
    // Discover literal sources on the server, independent of the browser
    // composer. No source is opened until the model proposes the bound read.
    const sourceEligible=!!(text&&!projectId&&!references&&!input.externalRead&&!input.publicSearchQuery&&!contentRef&&!documentMission&&externalSession&&externalSession.expiresAt>Date.now()&&!unsafeLookup(text));
    const repository=sourceEligible&&externalSession?.allowGitHub?chatRepositoryRead(text!):null;
    const doc=sourceEligible&&externalSession?.allowGoogleDocs&&!externalSession.nativeSourcesOnly?googleDocumentFromMessage(text!):null;
    const linkedGrant=externalSession&&(repository||doc)?storedExternalConsent.parse({input:repository?{action:"github.repositorySnapshot",repo:repository.repo,...(repository.file?{file:repository.file}:{})}:{action:"docs.get",fileId:doc},
      sessionId:externalSession.id,expiresAt:externalSession.expiresAt,dispatchMode:"ON_REQUEST",allowModelAccess:true}):null;
    const pageUrl=sourceEligible&&externalSession?.allowPublicPage?publicPageFromMessage(text!):null;
    const pageGrant=pageUrl&&externalSession?storedExternalConsent.parse({input:{action:"web.publicPage",url:pageUrl},
      sessionId:externalSession.id,expiresAt:externalSession.expiresAt,dispatchMode:"ON_REQUEST",allowModelAccess:true}):null;
    const snapshot = { schemaVersion: 1, ...(input.storedTextQuestion?{storedTextQuestion:input.storedTextQuestion}:{}), ...(documentMission?{documentMissionV1:"pdf"}:{}), conversationId: conversation.id, throughSeq: message.seq,
      ...(resetAfter?{accountChatResetAfter:resetAfter}:{}),
      ...(deps.nativeAccountChat&&!projectId?{chatWakeTransport:accountChatTransportVersion}:{}),
      ...(deps.chatMissionSession?{chatMissionSession:deps.chatMissionSession}:{}),
      ...(deps.plainChatLane&&!projectId&&!contentRef&&(!references||(deps.allowFileSources&&!references.reply&&references.files.length>0))&&(!input.externalRead||chatReadIsNativeSource(externalInput?.action))?{chatLaneVersion:plainChatLaneVersion}:{}),
      ...(projectId ? { projectId } : {}),...(input.model?{selectedModel:input.model,modelRouteVersion}:{}),...(references?{chatReferences:references}:{}),
      ...(input.externalRead&&externalSession&&!(externalInput?.action==="web.publicPage"&&unsafeLookup(text??""))?{externalRead:storedExternalConsent.parse({...input.externalRead,sessionId:externalSession.id,expiresAt:externalSession.expiresAt})}:linkedGrant?{externalRead:linkedGrant}:pageGrant?{externalRead:pageGrant}:webGrant?{externalRead:webGrant}:{}) };
    const { rows: [task] } = await client.query<{ id: string }>(`
      INSERT INTO tasks(user_id,conversation_id,project_id,kind,title,objective,acceptance,authorized_scope,status,source_message_id,request_hash)
      VALUES ($1,$2,$3,'CHAT','Chat response','Answer accepted turn',$4::jsonb,$5::jsonb,'QUEUED',$6,$7)
      RETURNING id
    `, [userId, conversation.id, projectId, JSON.stringify(snapshot),
      projectId ? JSON.stringify({ kind: "AION_PROJECT_CHAT_V1", projectId }) : null, message.id, hash]);
    if (!task) throw new Error("Missing task");
    const receipt: Receipt = { messageId: message.id, taskId: task.id, seq: message.seq,
      status: "QUEUED", acceptedAt: message.created_at.toISOString(),
      ...(projectId ? { projectId } : {}),...(input.model?{selectedModel:input.model}:{}) };
    await client.query(`
      INSERT INTO outbox(user_id,event_type,aggregate_id,event_key,payload)
      VALUES ($1,'CHAT_ACCEPTED',$2,$3,$4::jsonb)
    `, [userId, task.id, "CHAT_ACCEPTED:" + task.id, JSON.stringify({ ...receipt, conversationId: conversation.id })]);
    await appendConversationEvent(client, { userId, conversationId: conversation.id,
      eventType: "MESSAGE_RECEIVED", entityId: message.id, entityVersion: 1 });
    await appendConversationEvent(client, { userId, conversationId: conversation.id,
      eventType: "TASK_QUEUED", entityId: task.id, entityVersion: 1 });
    await client.query(`
      INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,response_ref,status)
      VALUES ($1,$2,$3,$4,$5,'COMPLETE')
    `, [userId, route, clientMessageId, hash, JSON.stringify(receipt)]);
    await client.query("COMMIT");
    return {receipt,replayed:false};
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Candidate handler only. No route registration, dispatch or model execution.
export function makeChatAdmission(deps: AdmissionDependencies) {
  const response = (value: object, status: number) => Response.json(value, {
    status, headers: { "cache-control": "no-store" },
  });
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return response({ code: "METHOD_NOT_ALLOWED" }, 405);
    try {
      const principal = await deps.authenticate(request);
      if (!principal) return response({ code: "UNAUTHENTICATED" }, 401);
      if (!principal.csrfValid) return response({ code: "FORBIDDEN" }, 403);
      const input=await readRequest(request,deps.expectedProjectId);
      const client = await deps.pool.connect();
      try {
        const {receipt,replayed}=await accept(client,principal.userId,input,deps);
        return Response.json(receipt,{status:202,headers:{"cache-control":"no-store",...(replayed?{"x-aion-internal-replay":"1"}:{})}});
      } finally {
        client.release();
      }
    } catch (error) {
      if (error instanceof AdmissionError) return response({ code: error.code }, error.status);
      if(error instanceof ChatReferenceError)return response({code:error.code},error.code==="CHAT_REFERENCE_TOO_LARGE"?413:error.code==="CHAT_REFERENCE_CHANGED"?409:404);
      return response({ code: "ADMISSION_UNAVAILABLE" }, 503);
    }
  };
}
