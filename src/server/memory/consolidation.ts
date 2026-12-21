import {accountMessageAfterResetSql,readAccountChatReset} from "../chat/account-chat-reset.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";
import {staleAutomaticMemorySql,verifyAutomaticMessageSources,liveAutomaticMessageSql} from "./automatic-message-policy.js";
import { createHash, randomUUID } from "node:crypto";
import {lockConversation} from "../chat/events.js";
import type { AuthPool } from "../auth/identity.js";

/**
 * Knowledge consolidation (Fases 02–03): turns a range of intact
 * conversation messages into an auditable `context_summaries` record.
 *
 * The consolidation is deliberately deterministic and extractive: it
 * stores a bounded digest of the source texts plus a source manifest
 * (message ids, sequence range and a SHA-256 over the sources). It never
 * invents synthesized claims — semantic rewriting belongs to the brain
 * layer, which can later replace `content` for the same manifest. Every
 * consolidation writes an `audit_events` row, and any later correction of
 * a covered message invalidates the summary in the same transaction as
 * the correction (see `invalidateSummariesForMessage`, called by the chat
 * revision flow), so stale consolidations never silently survive edits.
 */
export class ConsolidationError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

type Db = Pick<AuthPool, "query"> | Awaited<ReturnType<AuthPool["connect"]>>;

export interface ConsolidationSummary {
  id: string;
  conversationId: string;
  projectId: string | null;
  sourceSeqStart: number;
  sourceSeqEnd: number;
  content: string;
  messageCount: number;
  contentSha256: string;
  valid: boolean;
  createdAt: Date;
}

interface SourceRow {
  id: string;
  seq: number;
  role: string;
  content_text: string | null;
  content_ref: string | null;
  content_hash: string;
}

export const CONSOLIDATION_WINDOW=2500;
const MAX_DIGEST_CHARS = 8000;
const MAX_LINE_CHARS = 280;

/** The same intactness discipline as buildChatContext: only final user /
 *  assistant messages, and a message that was later revised away (or whose
 *  prompt was revised away) never enters a consolidation. */
const intactSourcesSql = `
  SELECT m.id, m.seq, m.role,
    CASE WHEN m.generation_id IS NULL THEN left(m.content_text,280) ELSE parts.excerpt END AS content_text,
    m.content_ref,CASE WHEN m.generation_id IS NULL THEN
      encode(sha256(convert_to(COALESCE(m.content_text,m.content_ref,''),'UTF8')),'hex')
      ELSE parts.digest END AS content_hash
  FROM messages m
  LEFT JOIN LATERAL (
    SELECT left(string_agg(left(seg.content_text,280),'' ORDER BY seg.segment_no),280) AS excerpt,
      encode(sha256(convert_to(string_agg(seg.sha256,':' ORDER BY seg.segment_no),'UTF8')),'hex') AS digest
    FROM message_segments seg WHERE seg.user_id=m.user_id AND seg.message_id=m.id
    HAVING count(*)>0 AND count(*)=max(seg.segment_no) AND min(seg.segment_no)=1
      AND bool_and(seg.content_text IS NOT NULL AND seg.sha256=encode(sha256(convert_to(seg.content_text,'UTF8')),'hex'))
  ) parts ON m.generation_id IS NOT NULL
  WHERE m.user_id = $1 AND m.conversation_id = $2
    AND m.project_id IS NOT DISTINCT FROM $3::uuid
    AND m.seq BETWEEN $5 AND $4 AND ${accountMessageAfterResetSql()}
    AND (m.generation_id IS NULL OR parts.digest IS NOT NULL)
    AND ((m.role = 'USER' AND m.status = 'RECEIVED')
      OR (m.role = 'ASSISTANT' AND m.status = 'COMPLETE'))
    AND NOT EXISTS (
      SELECT 1 FROM messages n
      WHERE n.user_id = m.user_id AND n.conversation_id = m.conversation_id
        AND n.project_id IS NOT DISTINCT FROM m.project_id
        AND n.revision_of_id = m.id)
    AND NOT EXISTS (
      SELECT 1 FROM messages n
      WHERE n.user_id = m.user_id AND n.conversation_id = m.conversation_id
        AND n.project_id IS NOT DISTINCT FROM m.project_id
        AND n.role = 'USER' AND n.revision_of_id = m.reply_to_id)
    AND NOT EXISTS (
      SELECT 1 FROM memories blocked JOIN memory_sources src
        ON src.user_id=blocked.user_id AND src.memory_id=blocked.id
      WHERE blocked.user_id=m.user_id AND blocked.project_id IS NOT DISTINCT FROM m.project_id
        AND ${staleAutomaticMemorySql} AND src.source_type='MESSAGE'
        AND src.source_id IN (m.id::text,m.reply_to_id::text))
  ORDER BY m.seq ASC LIMIT 2501`;

function digestOf(rows: readonly SourceRow[]): { content: string; sha256: string } {
  const whole = createHash("sha256");
  const lines: string[] = [];
  let used = 0;
  for (const row of rows) {
    whole.update(row.id+"\n"+row.content_hash+"\n");
  }
  // Spread the bounded digest across the whole window, instead of filling
  // it entirely from the first few messages. Exact intact sources remain
  // available to the history-retrieval path.
  const count=Math.min(rows.length,24);
  for(let i=0;i<count;i++){
    const row=rows[Math.floor(i*(rows.length-1)/Math.max(1,count-1))]!;
    const text=row.content_text===null?"[stored file message]":row.content_text.replace(/\s+/g," ").trim().slice(0,MAX_LINE_CHARS);
    const line=`[${row.seq}] ${row.role}: ${text}`;
    if(used+line.length+1<=MAX_DIGEST_CHARS-100){lines.push(line);used+=line.length+1;}
  }
  if(lines.length<rows.length)
    lines.push("[Bounded digest: "+lines.length+" of "+rows.length+" source excerpts; omitted text remains in history.]");
  return { content: lines.join("\n"), sha256: whole.digest("hex") };
}

export async function consolidateConversation(
  pool: AuthPool,
  userId: string,
  input: { conversationId: string; projectId?: string | null; fromSeq?:number; throughSeq?: number; automatic?:boolean },
): Promise<ConsolidationSummary> {
  const projectId = input.projectId ?? null;
  let fromSeq=input.fromSeq??1;
  const throughSeq=input.throughSeq??2147483647;
  if(!Number.isSafeInteger(fromSeq)||!Number.isSafeInteger(throughSeq)||fromSeq<1||throughSeq>2147483647||fromSeq>throughSeq)
    throw new ConsolidationError(400,"INVALID_CONSOLIDATION_RANGE");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    if(input.automatic){
      const controls=await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 AND dispatch_enabled FOR SHARE",[userId]);
      if(!controls.rows.length)throw new ConsolidationError(409,"WINDOW_NOT_READY");
    }
    const { rows: [conversation] } = await db.query<{ id: string }>(
      "SELECT c.id FROM conversations c JOIN users u ON u.id=c.user_id AND u.status='ACTIVE' WHERE c.user_id=$1 AND c.id=$2 AND c.kind='MAIN' FOR UPDATE OF c",
      [userId, input.conversationId]);
    if (!conversation) throw new ConsolidationError(404, "CONVERSATION_NOT_FOUND");
    if (projectId) {
      const { rows: [project] } = await db.query<{ id: string }>(
        "SELECT id FROM projects WHERE user_id = $1 AND id = $2 AND status = 'ACTIVE' FOR SHARE",
        [userId, projectId]);
      if (!project) throw new ConsolidationError(404, "PROJECT_NOT_FOUND");
    }
    if(input.automatic){
      const {rows:[cursor]}=await db.query<{last:number}>(`SELECT COALESCE(max(source_seq_end),0) AS last FROM context_summaries
        WHERE user_id=$1 AND conversation_id=$2 AND project_id IS NOT DISTINCT FROM $3::uuid
          AND source_manifest->'automaticWindow'='true'::jsonb`,[userId,input.conversationId,projectId]);
      const reset=projectId?0:await readAccountChatReset(db,userId,input.conversationId);
      fromSeq=Math.max(cursor?.last??0,reset)+1;
    }
    const { rows: selected } = await db.query<SourceRow>(
      intactSourcesSql, [userId, input.conversationId, projectId, throughSeq,fromSeq]);
    if(input.automatic&&selected.length<CONSOLIDATION_WINDOW)throw new ConsolidationError(409,"WINDOW_NOT_READY");
    if(!input.automatic&&selected.length>CONSOLIDATION_WINDOW)throw new ConsolidationError(409,"CONSOLIDATION_RANGE_TOO_LARGE");
    const sources=selected.slice(0,CONSOLIDATION_WINDOW);
    if (!sources.length) throw new ConsolidationError(409, "NOTHING_TO_CONSOLIDATE");
    const start = sources[0]!.seq;
    const end = sources[sources.length - 1]!.seq;
    const { rows: [existing] } = await db.query<{
      id: string; content: string; source_manifest: { messageCount: number; contentSha256: string };
      created_at: Date;
    }>(
      `SELECT id, content, source_manifest, created_at FROM context_summaries
       WHERE user_id = $1 AND conversation_id = $2
         AND project_id IS NOT DISTINCT FROM $3::uuid
         AND source_seq_start = $4 AND source_seq_end = $5 AND valid AND source_manifest->>'kind'='EXTRACTIVE_DIGEST_V2'
         AND COALESCE(source_manifest->'automaticWindow'='true'::jsonb,false)=$7
         AND source_manifest->'messageIds'=$6::jsonb
       ORDER BY created_at DESC,id LIMIT 1`,
      [userId, input.conversationId, projectId, start, end,JSON.stringify(sources.map(row=>row.id)),input.automatic===true]);
    if (existing) {
      await db.query("COMMIT");
      return {
        id: existing.id, conversationId: input.conversationId, projectId,
        sourceSeqStart: start, sourceSeqEnd: end, content: existing.content,
        messageCount: existing.source_manifest.messageCount,
        contentSha256: existing.source_manifest.contentSha256,
        valid: true, createdAt: existing.created_at,
      };
    }
    const { content, sha256 } = digestOf(sources);
    const manifest = {
      version: 2,
      kind: "EXTRACTIVE_DIGEST_V2",
      ...(input.automatic?{automaticWindow:true}:{}),
      messageIds: sources.map((row) => row.id),
      messageCount: sources.length,
      contentSha256: sha256,
    };
    const id = randomUUID();
    const { rows: [inserted] } = await db.query<{ created_at: Date }>(
      `INSERT INTO context_summaries
         (id, user_id, conversation_id, project_id, source_seq_start, source_seq_end, content, source_manifest, valid)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, true)
       RETURNING created_at`,
      [id, userId, input.conversationId, projectId, start, end, content, JSON.stringify(manifest)]);
    if (!inserted) throw new Error("CONSOLIDATION_INSERT_MISSING");
    await db.query(
      `INSERT INTO audit_events
         (user_id, actor_type, actor_id, event_type, resource_type, resource_id, safe_metadata, occurred_at)
       VALUES ($1, CASE WHEN $5::boolean THEN 'SYSTEM' ELSE 'USER' END, $2, 'MEMORY_CONSOLIDATED', 'CONVERSATION', $3, $4::jsonb, clock_timestamp())`,
      [userId, userId, input.conversationId, JSON.stringify({
        summaryId: id, projectId, sourceSeqStart: start, sourceSeqEnd: end,
        messageCount: sources.length, contentSha256: sha256,
      }),input.automatic===true]);
    await db.query("COMMIT");
    return {
      id, conversationId: input.conversationId, projectId,
      sourceSeqStart: start, sourceSeqEnd: end, content,
      messageCount: sources.length, contentSha256: sha256,
      valid: true, createdAt: inserted.created_at,
    };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

/** Invalidate every still-valid summary whose source manifest covers the
 *  given message. Called inside the correction transaction so a corrected
 *  or superseded text can never keep circulating through an old summary. */
export async function invalidateSummariesForMessage(
  db: Db,
  userId: string,
  messageId: string,
): Promise<number> {
  const { rows } = await db.query(
    `UPDATE context_summaries SET valid = false,content = ''
     WHERE user_id = $1 AND valid
       AND (source_manifest -> 'messageIds') @> $2::jsonb
     RETURNING id`,
    [userId, JSON.stringify([messageId])]);
  return rows.length;
}

export async function listConsolidations(
  pool: AuthPool,
  userId: string,
  input: { conversationId: string; projectId?: string | null; includeInvalid?: boolean },
): Promise<ConsolidationSummary[]> {
  const projectId = input.projectId ?? null;
  const { rows } = await pool.query<{
    id: string; source_seq_start: number; source_seq_end: number; content: string;
    source_manifest: { messageCount: number; contentSha256: string };
    valid: boolean; created_at: Date;
  }>(
    `SELECT id, source_seq_start, source_seq_end, content, source_manifest, valid, created_at
     FROM context_summaries
     WHERE user_id = $1 AND conversation_id = $2
       AND project_id IS NOT DISTINCT FROM $3::uuid
       AND ($4 OR valid)
     ORDER BY source_seq_end DESC, created_at DESC`,
    [userId, input.conversationId, projectId, input.includeInvalid === true]);
  return rows.map((row) => ({
    id: row.id, conversationId: input.conversationId, projectId,
    sourceSeqStart: row.source_seq_start, sourceSeqEnd: row.source_seq_end,
    content: row.content, messageCount: row.source_manifest.messageCount,
    contentSha256: row.source_manifest.contentSha256,
    valid: row.valid, createdAt: row.created_at,
  }));
}

const contentHash=(x:string)=>createHash("sha256").update(x,"utf8").digest("hex");
/** A semantic consolidation is an explicit owner promotion of an existing
 * completed, budget-settled chat answer which actually saw the base digest.
 * No second provider call and no unproven text from a client. */
export async function confirmSemanticConsolidation(pool:AuthPool,userId:string,input:{
  conversationId:string;projectId?:string;baseSummaryId:string;answerId:string;
}){
  const projectId=input.projectId??null;
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    if(!await lockConversation(db,userId,input.conversationId))
      throw new ConsolidationError(404,"CONVERSATION_NOT_FOUND");
    const {rows:[owner]}=await db.query(`SELECT u.id FROM users u JOIN conversations c ON c.user_id=u.id AND c.kind='MAIN'
      WHERE u.id=$1 AND u.status='ACTIVE' AND c.id=$2
        AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=u.id AND p.id=$3 AND p.status='ACTIVE'))`,
      [userId,input.conversationId,projectId]);
    if(!owner)throw new ConsolidationError(404,"CONVERSATION_NOT_FOUND");
    const {rows:[base]}=await db.query<{id:string;source_seq_start:number;source_seq_end:number;content:string;source_manifest:unknown}>(`
      SELECT id,source_seq_start,source_seq_end,content,source_manifest FROM context_summaries
      WHERE user_id=$1 AND conversation_id=$2 AND project_id IS NOT DISTINCT FROM $3::uuid AND id=$4 AND valid
        AND source_manifest->>'kind' IN ('EXTRACTIVE_DIGEST_V1','EXTRACTIVE_DIGEST_V2') FOR SHARE
    `,[userId,input.conversationId,projectId,input.baseSummaryId]);
    if(!base)throw new ConsolidationError(409,"BASE_SUMMARY_CHANGED");
    const manifest=base.source_manifest as {messageIds?:unknown};
    if(!Array.isArray(manifest?.messageIds)||!manifest.messageIds.length||manifest.messageIds.length>CONSOLIDATION_WINDOW||
      manifest.messageIds.some(x=>typeof x!=="string"))throw new ConsolidationError(409,"BASE_SUMMARY_CHANGED");
    if(!await verifyAutomaticMessageSources(db,{userId,conversationId:input.conversationId,projectId},manifest.messageIds as string[]))
      throw new ConsolidationError(409,"BASE_SUMMARY_CHANGED");
    const expected=contentHash(JSON.stringify([base.content,base.source_seq_start,base.source_seq_end]));
    const {rows:[answer]}=await db.query<{id:string;reply_to_id:string;input_ref:string}>(`
      SELECT m.id,m.reply_to_id,s.input_ref FROM messages m JOIN tasks t ON t.user_id=m.user_id AND t.result_ref=m.id::text
        AND t.source_message_id=m.reply_to_id AND t.conversation_id=m.conversation_id AND t.project_id IS NOT DISTINCT FROM m.project_id
      JOIN plan_versions p ON p.user_id=t.user_id AND p.task_id=t.id AND p.version_no=t.active_plan_version
      JOIN steps s ON s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=p.id AND s.output_ref=m.id::text
        AND s.status='DONE' AND s.kind='COGNITIVE'
      JOIN operations op ON op.user_id=t.user_id AND op.task_id=t.id AND op.step_id=s.id AND op.tool_id='brain.generate' AND op.status='CONFIRMED'
      JOIN budget_reservations r ON r.user_id=t.user_id AND r.operation_id=op.id AND r.attempt_no=1 AND r.status='SETTLED'
      JOIN inbox_receipts receipt ON receipt.user_id=t.user_id AND receipt.event_key='CHAT_RESULT:'||t.id::text AND receipt.result_ref=m.id::text
      WHERE m.user_id=$1 AND m.conversation_id=$2 AND m.project_id IS NOT DISTINCT FROM $3::uuid
        AND m.id=$4 AND m.role='ASSISTANT' AND m.status='COMPLETE' AND m.generation_id IS NOT NULL
        AND m.seq>$5 AND t.kind='CHAT' AND t.status='COMPLETED'
        AND ${liveAutomaticMessageSql}
        AND NOT EXISTS(SELECT 1 FROM messages n WHERE n.user_id=m.user_id AND n.conversation_id=m.conversation_id
          AND n.project_id IS NOT DISTINCT FROM m.project_id AND n.revision_of_id IN (m.id,m.reply_to_id))
      LIMIT 1
    `,[userId,input.conversationId,projectId,input.answerId,base.source_seq_end]);
    if(!answer?.input_ref)throw new ConsolidationError(409,"SUMMARY_ANSWER_NOT_ATTESTED");
    const proofs=(JSON.parse(answer.input_ref) as {summaryProofs?:{id:string;sha256:string}[]}).summaryProofs;
    if(!Array.isArray(proofs)||proofs.length!==1||!proofs.some(x=>x?.id===base.id&&x.sha256===expected))
      throw new ConsolidationError(409,"SUMMARY_SOURCE_NOT_ATTESTED");
    const {rows:pieces}=await db.query<{segment_no:number;content_text:string|null;sha256:string}>(`
      SELECT segment_no,CASE WHEN octet_length(content_text)<=12000 THEN content_text END AS content_text,sha256
      FROM message_segments WHERE user_id=$1 AND message_id=$2 ORDER BY segment_no LIMIT 33
    `,[userId,answer.id]);
    if(!pieces.length||pieces.length>32||pieces.some((part,i)=>part.segment_no!==i+1||part.content_text===null||contentHash(part.content_text)!==part.sha256))
      throw new ConsolidationError(409,"SUMMARY_CONTENT_NOT_VERIFIED");
    const content=pieces.map(x=>x.content_text).join("");
    if(!content.trim()||Buffer.byteLength(content,"utf8")>12000)throw new ConsolidationError(409,"SUMMARY_SIZE_INVALID");
    const {rows:[previous]}=await db.query<{id:string}>(`
      SELECT id FROM context_summaries WHERE user_id=$1 AND conversation_id=$2 AND project_id IS NOT DISTINCT FROM $3::uuid
        AND valid AND source_manifest->>'kind'='OWNER_CONFIRMED_SYNTHESIS_V1' AND source_manifest->>'answerId'=$4
        AND source_manifest->>'baseSummaryId'=$5 LIMIT 1
    `,[userId,input.conversationId,projectId,answer.id,base.id]);
    if(previous){await db.query("COMMIT");return {id:previous.id};}
    const id=randomUUID(),messageIds=[...new Set([...manifest.messageIds,answer.id,answer.reply_to_id])];
    await db.query(`INSERT INTO context_summaries(id,user_id,conversation_id,project_id,source_seq_start,source_seq_end,content,source_manifest,valid)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,true)`,[id,userId,input.conversationId,projectId,
        base.source_seq_start,base.source_seq_end,content,JSON.stringify({version:1,kind:"OWNER_CONFIRMED_SYNTHESIS_V1",
          baseSummaryId:base.id,answerId:answer.id,coverage:"BOUNDED_EXCERPT",messageIds,messageCount:messageIds.length,contentSha256:contentHash(content)})]);
    await db.query(`INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,'USER',$1::uuid::text,'MEMORY_SYNTHESIS_CONFIRMED','CONVERSATION',$2,$3::jsonb,clock_timestamp())`,
      [userId,input.conversationId,JSON.stringify({summaryId:id,baseSummaryId:base.id,answerId:answer.id})]);
    await db.query("COMMIT");return {id};
  }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}
  finally{db.release();}
}

/** One complete owner/project window per sweep. Cursor is the immutable
 * range of even invalidated automatic windows: do not reintroduce deleted
 * or superseded source content by rebuilding an old window. */
export async function sweepConsolidation(pool:AuthPool,ownerSub:string,allowProject:boolean){
  const {rows:scopes}=await pool.query<{user_id:string;conversation_id:string;project_id:string|null}>(`
    WITH scope AS (
      SELECT c.user_id,c.id AS conversation_id,m.project_id
      FROM conversations c JOIN users u ON u.id=c.user_id AND u.status='ACTIVE' AND u.google_issuer=$1 AND u.google_sub=$2
      JOIN system_controls ctl ON ctl.user_id=c.user_id AND ctl.dispatch_enabled
      JOIN messages m ON m.user_id=c.user_id AND m.conversation_id=c.id
      WHERE c.kind='MAIN' AND (m.project_id IS NULL OR ($3::boolean AND EXISTS(
        SELECT 1 FROM projects p WHERE p.user_id=c.user_id AND p.id=m.project_id AND p.status='ACTIVE')))
        AND ((m.role='USER' AND m.status='RECEIVED') OR (m.role='ASSISTANT' AND m.status='COMPLETE'))
        AND ${accountMessageAfterResetSql()}
        AND ${liveAutomaticMessageSql}
        AND NOT EXISTS(SELECT 1 FROM messages n WHERE n.user_id=m.user_id AND n.conversation_id=m.conversation_id
          AND n.project_id IS NOT DISTINCT FROM m.project_id AND n.revision_of_id IN (m.id,m.reply_to_id))
        AND m.seq>COALESCE((SELECT max(cs.source_seq_end) FROM context_summaries cs
          WHERE cs.user_id=m.user_id AND cs.conversation_id=m.conversation_id
            AND cs.project_id IS NOT DISTINCT FROM m.project_id AND cs.source_manifest->'automaticWindow'='true'::jsonb),0)
      GROUP BY c.user_id,c.id,m.project_id HAVING count(*)>=${CONSOLIDATION_WINDOW}
      ORDER BY min(m.seq),m.project_id NULLS FIRST LIMIT 4
    ) SELECT * FROM scope`,[GOOGLE_ISSUER,ownerSub,allowProject]);
  for(const scope of scopes){
    try{await consolidateConversation(pool,scope.user_id,{conversationId:scope.conversation_id,projectId:scope.project_id,automatic:true});return true;}
    catch(error){if(!(error instanceof ConsolidationError&&error.code==="WINDOW_NOT_READY"))throw error;}
  }
  return false;
}
