import {accountMessageAfterResetSql,accountResetCutoffSql} from "./account-chat-reset.js";
import {publicChatTaskReason} from "./public-task-reason.js";
import { createHmac, timingSafeEqual } from "node:crypto";

type Row = {
  document_mission?:boolean; plan_version:number|null; tool_ids:string[];
  mission_id?:string|null; mission_status?:string|null; mission_version?:number|null;
  mission_updated_at?:Date|null; mission_planned_steps?:number|null; mission_completed_steps?:number|null;
  search_receipt:string|null; search_state:string|null; chat_task_id: string | null; chat_stop_requested: boolean | null;
  id: string; seq: number; role: string; status: string; task_status: string | null; task_reason: string | null; superseded: boolean; project_id: string | null;
  reply_to_id: string | null; revision_of_id: string | null; content_text: string | null;
  content_ref: string | null; body_deferred: boolean; generation_id: string | null; version: number; created_at: Date; updated_at: Date;
};
type ReadDependencies = {
  db: { query<T>(sql: string, params: unknown[]): Promise<{ rows: T[] }> };
  authenticate(request: Request): Promise<{ userId: string } | null>;
  cursorKey: Uint8Array;
  projectId?:string|null;
  replay?:{conversationId:string;messageIds:string[]};
};

// Shared, owner-scoped projection for the history snapshot and event catch-up.
export function makeChatHistory(deps: ReadDependencies) {
  if (deps.cursorKey.byteLength < 32) throw new Error("CHAT_HISTORY_CURSOR_KEY_REQUIRED");
  const key = Buffer.from(deps.cursorKey);
  function tag(userId: string, conversationId: string, seq: number) {
    return createHmac("sha256", key).update(JSON.stringify(deps.projectId?["project-chat-history-v1",userId,conversationId,deps.projectId,seq]:["chat-history-v1", userId, conversationId, seq])).digest();
  }
  const response = (body: object, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET") return response({ code: "METHOD_NOT_ALLOWED" }, 405);
    try {
      const principal = await deps.authenticate(request);
      if (!principal) return response({ code: "UNAUTHENTICATED" }, 401);
      const params = new URL(request.url).searchParams;
      const specified = params.get("limit") ?? "30";
      const limit = Number(specified);
      const cursor = params.get("cursor");
      if (!/^[1-9][0-9]?$/.test(specified) || limit > 50 || params.getAll("limit").length > 1 ||
          params.getAll("cursor").length > 1 || (cursor !== null && !/^[A-Za-z0-9_-]{48}$/.test(cursor))) {
        return response({ code: "INVALID_PAGE" }, 400);
      }

      const { userId } = principal;
      const projectId=deps.projectId??null;
      if(projectId&&!(await deps.db.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE'",[userId,projectId])).rows.length)return response({code:"NOT_FOUND"},404);
      const { rows: [conversation] } = await deps.db.query<{ id:string;event_seq:number;reset_after?:number }>(
        `SELECT c.id,c.event_seq,CASE WHEN $2::uuid IS NULL THEN ${accountResetCutoffSql("c.user_id","c.id")} ELSE 0 END AS reset_after FROM conversations c WHERE c.user_id=$1 AND c.kind='MAIN'`, [userId,projectId]);
      if (!conversation) {
        return cursor === null ? response({ conversationId: null, messages: [], nextCursor: null }) :
          response({ code: "INVALID_CURSOR" }, 400);
      }
      if(deps.replay&&deps.replay.conversationId!==conversation.id)return response({code:"INVALID_CURSOR"},409);
      let before: number | null = null;
      if (cursor !== null) {
        const data = Buffer.from(cursor, "base64url");
        before = data.readUInt32BE(0);
        if (before < 1 || before > 2_147_483_647 || !timingSafeEqual(data.subarray(4), tag(userId, conversation.id, before))) {
          return response({ code: "INVALID_CURSOR" }, 400);
        }
      }
      const replay=deps.replay;
      const { rows } = await deps.db.query<Row>(`
        SELECT m.id,m.seq,m.role,m.status,m.project_id,m.reply_to_id,m.revision_of_id,m.content_ref,m.generation_id,m.version,m.created_at,m.updated_at,
          CASE WHEN m.content_ref IS NULL AND m.generation_id IS NULL AND char_length(m.content_text)<=4000 THEN m.content_text ELSE NULL END AS content_text,
          COALESCE(char_length(m.content_text)>4000,false) AS body_deferred,
          CASE WHEN m.role='USER' THEN latest.document_mission ELSE EXISTS(
            SELECT 1 FROM tasks d WHERE d.user_id=m.user_id AND d.conversation_id=m.conversation_id
              AND d.source_message_id=m.reply_to_id AND d.kind='CHAT' AND d.result_ref=m.id::text
              AND d.project_id IS NULL AND d.acceptance->>'documentMissionV1'='pdf'
          ) END AS document_mission,
          latest.active_plan_version AS plan_version,
          ARRAY(SELECT substring(s.output_ref from '"toolId":"(aion_[a-z_]{1,72})"')
            FROM steps s JOIN plan_versions p ON p.id=s.plan_version_id AND p.user_id=s.user_id AND p.task_id=s.task_id
            WHERE s.user_id=m.user_id AND s.task_id=latest.id AND s.status='DONE'
              AND starts_with(s.output_ref,'AION_CHAT_TOOL_V1:') ORDER BY p.version_no LIMIT 8) AS tool_ids,
          latest.status AS task_status,latest.reason_code AS task_reason,
          mission.id AS mission_id,mission.status AS mission_status,mission.version AS mission_version,
          mission.updated_at AS mission_updated_at,progress.planned AS mission_planned_steps,
          progress.completed AS mission_completed_steps,
          CASE WHEN m.role='USER' AND latest.root_task_id IS NULL THEN latest.id ELSE NULL END AS chat_task_id,
          lookup.response_ref AS search_receipt,CASE WHEN latest.browser_phase IS NOT NULL THEN latest.browser_phase
            ELSE COALESCE(lookup.status::text,CASE WHEN latest.explicit_search AND latest.status IN ('BLOCKED','PARTIAL','COMPLETED')
            THEN 'NOT_EXECUTED' END) END AS search_state,
          latest.cancel_requested_at IS NOT NULL AS chat_stop_requested,
          (EXISTS(SELECT 1 FROM messages n WHERE n.user_id=m.user_id AND n.conversation_id=m.conversation_id AND n.project_id IS NOT DISTINCT FROM m.project_id AND n.revision_of_id=m.id) OR EXISTS(SELECT 1 FROM messages n WHERE n.user_id=m.user_id AND n.conversation_id=m.conversation_id AND n.project_id IS NOT DISTINCT FROM m.project_id AND n.role='USER' AND n.revision_of_id=m.reply_to_id)) AS superseded
        FROM messages m
        LEFT JOIN LATERAL (
          SELECT t.id,t.status,t.active_plan_version,t.reason_code,t.root_task_id,t.cancel_requested_at,t.acceptance->>'documentMissionV1'='pdf' AS document_mission,
            t.acceptance->'externalRead'->'input'->>'action' AS read_kind,
            CASE WHEN t.status='RUNNING' AND t.lease_until>clock_timestamp() THEN t.acceptance->>'chatBrowserActive' END AS browser_phase,
            t.acceptance->'externalRead'->>'explicitPublicQuery'='true' AS explicit_search,
            t.acceptance->>'chatMissionTaskId' AS linked_mission_id
          FROM tasks t WHERE t.user_id=m.user_id AND t.source_message_id=m.id AND t.kind='CHAT'
            AND t.conversation_id=m.conversation_id AND t.project_id IS NOT DISTINCT FROM m.project_id
          ORDER BY t.created_at DESC,t.id DESC LIMIT 1
        ) latest ON true
        LEFT JOIN api_idempotency lookup ON m.role='USER' AND latest.read_kind='web.publicSearch'
          AND lookup.user_id=m.user_id AND lookup.request_id=latest.id::text AND lookup.route_key='CORE_APPROVED_EXTERNAL_READ_V1'
        LEFT JOIN tasks mission ON m.role='USER' AND latest.root_task_id IS NULL
          AND mission.id=CASE WHEN latest.linked_mission_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN latest.linked_mission_id::uuid END
          AND mission.kind='MISSION' AND mission.user_id=m.user_id
          AND mission.conversation_id=m.conversation_id AND mission.project_id IS NOT DISTINCT FROM m.project_id
          AND mission.source_message_id=m.id AND mission.acceptance->'chatOrigin'->>'taskId'=latest.id::text
        LEFT JOIN LATERAL (
          SELECT count(*)::int AS planned, (count(*) FILTER(WHERE s.status='DONE'))::int AS completed
          FROM plan_versions p JOIN steps s ON s.user_id=p.user_id AND s.task_id=p.task_id AND s.plan_version_id=p.id
          WHERE mission.id IS NOT NULL AND p.user_id=mission.user_id AND p.task_id=mission.id
            AND p.version_no=mission.active_plan_version
        ) progress ON mission.id IS NOT NULL
        WHERE m.user_id=$1 AND m.conversation_id=$2 AND m.project_id IS NOT DISTINCT FROM $5::uuid AND (m.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=m.user_id AND p.id=m.project_id AND p.status='ACTIVE')) AND ($3::int IS NULL OR m.seq < $3) AND ${accountMessageAfterResetSql()}
        AND NOT EXISTS(SELECT 1 FROM tasks internal WHERE internal.user_id=m.user_id AND internal.conversation_id=m.conversation_id
          AND internal.project_id IS NOT DISTINCT FROM m.project_id AND internal.acceptance->'chatMissionInternal'='true'::jsonb
          AND internal.source_message_id=COALESCE(m.reply_to_id,m.id))
        ${replay?"AND m.id=ANY($6::uuid[])":""}
        ORDER BY m.seq DESC LIMIT $4
      `, [userId, conversation.id, before, replay?replay.messageIds.length:limit + 1,projectId,...(replay?[replay.messageIds]:[])]);
      const page = replay ? rows : rows.slice(0, limit);
      const oldest = page.at(-1);
      let nextCursor: string | null = null;
      if (!replay && rows.length > limit && oldest) {
        const seqData = Buffer.alloc(4);
        seqData.writeUInt32BE(oldest.seq);
        nextCursor = Buffer.concat([seqData, tag(userId, conversation.id, oldest.seq)]).toString("base64url");
      }
      const messages = page.reverse().map(row => {
        const text = row.content_text;
        const privateContent = row.body_deferred || row.content_ref !== null || row.generation_id !== null || (text !== null && text.length > 4_000);
        return {
          id: row.id, seq: row.seq, role: row.role, status: row.status, projectId: row.project_id,
          replyToId: row.reply_to_id, revisionOfId: row.revision_of_id, version: row.version,
          createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
          preview: privateContent ? null : text?.slice(0, 240) ?? null, contentText: privateContent ? null : text,
          contentDeferred: privateContent, generationId: row.generation_id, taskStatus: row.task_status, taskReason: publicChatTaskReason(row.task_reason), superseded: row.superseded,
          ...(row.plan_version?{planVersion:row.plan_version,toolIds:row.tool_ids.filter(Boolean)}:{}),
          ...(row.document_mission?{documentMission:true}:{}),
          ...(row.mission_id&&row.mission_updated_at?{mission:{
            id:row.mission_id,status:row.mission_status,version:row.mission_version,
            updatedAt:row.mission_updated_at.toISOString(),plannedSteps:row.mission_planned_steps??0,
            completedSteps:row.mission_completed_steps??0,
          }}:{}),
          ...(row.search_state?{searchStatus:searchStatus(row.search_state,row.search_receipt,row.task_status)}:{}),
          chatTaskId:row.chat_task_id??null,chatStopRequested:row.chat_stop_requested===true,
        };
      });
      return response({ conversationId: conversation.id, eventAfter:conversation.event_seq, ...(conversation.reset_after?{accountResetAfter:conversation.reset_after}:{}), messages, nextCursor });
    } catch {
      return response({ code: "HISTORY_UNAVAILABLE" }, 503);
    }
  };
}


export function searchStatus(state:string,receipt:string|null,task:string|null){
  if(state==="PAGE_REQUESTED")return "Usando o navegador para conferir a página atual. Pode continuar conversando.";
  if(state==="SEARCH_INSUFFICIENT")return "A busca não confirmou o que falta. Estou conferindo no navegador; pode continuar conversando.";
  if(state==="NOT_EXECUTED")return "Busca não executada. Verifique a disponibilidade e renove a autorização.";
  if(state==="PENDING"&&task==="RUNNING")return "Pesquisando…";
  if(state==="CONFIRMED"&&receipt){
    try{
      const {result}=JSON.parse(JSON.parse(receipt).text);
      if(result?.attempts?.length===2){
        if(result.status==="SOURCES_AVAILABLE"&&result.sources?.length)return "Fontes encontradas na segunda busca";
        if(result.status==="NO_RESULTS")return "Nenhuma fonte confirmou após duas buscas";
      }
      if(Array.isArray(result?.researchPages)){
        const confirmed=result.researchPages.filter((p:unknown)=>p&&typeof p==="object"&&"status" in p&&p.status==="READ"&&"excerpt" in p&&typeof p.excerpt==="string"&&p.excerpt.length>0).length;
        if(confirmed>0)return confirmed===1?"1 fonte pública consultada":confirmed+" fontes públicas consultadas";
      }
      if(result?.page?.coverage==="RENDERED_EXCERPT")return "Página consultada no navegador";
      if(result?.page?.status==="LOGIN_REQUIRED")return "A página pediu login; não foi possível verificar.";
      if(result?.page?.status==="BROWSER_ACCESS_RESTRICTED")return "A página restringiu o acesso; não foi verificada.";
      if(result?.page?.status==="UNAVAILABLE")return "Não foi possível confirmar a página no navegador.";
      if(result?.status==="SOURCES_AVAILABLE"&&result.sources?.length)return "Fontes encontradas";
      if(result?.status==="NO_RESULTS"||result?.status==="NO_USABLE_SOURCES")return "Nenhuma fonte confirmou";
      if(result?.status==="INSUFFICIENT_BUDGET")return "Busca não iniciada: orçamento indisponível.";
      if(result?.status==="NOT_PUBLIC_QUERY")return "Busca não iniciada: envie só a parte pública da consulta.";
      if(result?.status==="CONSENT_INVALID"||result?.status==="SEARCH_NOT_AUTHORIZED")return "Busca não autorizada nesta mensagem.";
      if(result?.status==="SEARCH_TIMEOUT")return "A busca demorou demais e não retornou fontes confirmadas.";
      if(result?.status==="SEARCH_OUTCOME_UNCERTAIN")return "Não foi possível confirmar o resultado da busca.";
    }catch{/* no evidence */}
  }
  return "Busca indisponível";
}
