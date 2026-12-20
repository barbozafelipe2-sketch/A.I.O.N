import {staleAutomaticMemorySql} from "./automatic-message-policy.js";
import {createHash} from "node:crypto";
import type {AuthSql} from "../auth/postgres.js";

export type SummaryProof={id:string;sha256:string};
type SummaryRow={id:string;content:string;source_seq_start:number;source_seq_end:number};
const exactHash=(row:SummaryRow)=>createHash("sha256").update(JSON.stringify([row.content,row.source_seq_start,row.source_seq_end])).digest("hex");
const allowedScope=`
  FROM context_summaries cs JOIN users u ON u.id=cs.user_id AND u.status='ACTIVE'
  JOIN conversations c ON c.id=cs.conversation_id AND c.user_id=cs.user_id AND c.kind='MAIN'
  WHERE cs.user_id=$1 AND cs.conversation_id=$2 AND cs.project_id IS NOT DISTINCT FROM $3::uuid AND cs.valid
    AND (cs.source_manifest->>'kind' IS DISTINCT FROM 'OWNER_CONFIRMED_SYNTHESIS_V1'
      OR EXISTS(SELECT 1 FROM context_summaries parent WHERE parent.id::text=cs.source_manifest->>'baseSummaryId'
        AND parent.user_id=cs.user_id AND parent.conversation_id=cs.conversation_id
        AND parent.project_id IS NOT DISTINCT FROM cs.project_id AND parent.valid))
    AND NOT EXISTS (
      SELECT 1 FROM memories blocked JOIN memory_sources src
        ON src.user_id=blocked.user_id AND src.memory_id=blocked.id
      WHERE blocked.user_id=cs.user_id AND blocked.project_id IS NOT DISTINCT FROM cs.project_id
        AND ${staleAutomaticMemorySql} AND src.source_type='MESSAGE'
        AND ((cs.source_manifest->'messageIds') ? src.source_id OR EXISTS (
          SELECT 1 FROM messages reply WHERE reply.user_id=cs.user_id
            AND reply.conversation_id=cs.conversation_id
            AND reply.project_id IS NOT DISTINCT FROM cs.project_id
            AND reply.reply_to_id::text=src.source_id AND (cs.source_manifest->'messageIds') ? reply.id::text)))
    AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.id=$3 AND p.user_id=cs.user_id AND p.status='ACTIVE'))
`;
type Scope={userId:string;conversationId:string;projectId:string|null};
const termsOf=(query:string)=>[...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[])]
  .filter(term=>term.length>=4&&!boring.has(term)).slice(0,12);
const boring=new Set(["what","when","where","about","from","please","remember","could","would","tell","summarize",
  "qual","quando","onde","sobre","aquela","aquele","lembra","resume","recupera","histórico","historico","conversa","falamos"]);
// Search the actual stored source, not only the beginning of a lossy summary.
 // A proof identifies either a stored summary, an inline message or an immutable
 // message segment; the full source hash is rechecked at the paid permit.
const exactSourceScope=`
  FROM messages m JOIN users u ON u.id=m.user_id AND u.status='ACTIVE'
  JOIN conversations c ON c.id=m.conversation_id AND c.user_id=m.user_id AND c.kind='MAIN'
  JOIN LATERAL (
    SELECT m.id,m.content_text AS content
      WHERE m.content_ref IS NULL AND m.generation_id IS NULL
        AND m.content_text IS NOT NULL
    UNION ALL
    SELECT s.id,s.content_text FROM message_segments s
      WHERE s.user_id=m.user_id AND s.message_id=m.id AND s.content_text IS NOT NULL
        AND s.sha256=encode(sha256(convert_to(s.content_text,'UTF8')),'hex')
  ) src ON true
  WHERE m.user_id=$1 AND m.conversation_id=$2 AND m.project_id IS NOT DISTINCT FROM $3::uuid
    AND ((m.role='USER' AND m.status IN ('RECEIVED','COMPLETE'))
      OR (m.role='ASSISTANT' AND m.status='COMPLETE'))
    AND octet_length(src.content)<=262144
    AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM projects p
      WHERE p.id=$3 AND p.user_id=m.user_id AND p.status='ACTIVE'))
    AND NOT EXISTS (SELECT 1 FROM messages newer WHERE newer.user_id=m.user_id
      AND newer.conversation_id=m.conversation_id AND newer.project_id IS NOT DISTINCT FROM m.project_id
      AND newer.revision_of_id IN (m.id,m.reply_to_id))
    AND NOT EXISTS (SELECT 1 FROM memories blocked JOIN memory_sources ms
      ON ms.user_id=blocked.user_id AND ms.memory_id=blocked.id
      WHERE blocked.user_id=m.user_id AND blocked.project_id IS NOT DISTINCT FROM m.project_id
        AND ${staleAutomaticMemorySql} AND ms.source_type='MESSAGE'
        AND ms.source_id IN (m.id::text,m.reply_to_id::text))
`;
function matchingExcerpt(content:string,terms:readonly string[]){
  const lower=content.toLowerCase();
  const positions=terms.map(term=>lower.indexOf(term)).filter(i=>i>=0);
  const at=positions.length?Math.min(...positions):0;
  const start=Math.max(0,at-200);
  // Fit the existing chat context reader's 1250-character budget.
  return (start>0?"[Excerpt] ":"")+content.slice(start,start+1100);
}

export async function selectSummaryRecall(db:AuthSql,scope:Scope,before:number,query:string){
  const request=query.slice(0,1600);
  const explicit=/\[\[summary:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\]\]/i.exec(request)?.[1];
  const terms=explicit?[]:termsOf(request);if(!explicit&&!terms.length)return [];
  const {rows}=await db.query<SummaryRow>(`
    WITH matches AS (
      SELECT cs.id,cs.content,cs.source_seq_start,cs.source_seq_end,
        (SELECT count(*) FROM unnest($5::text[]) words(word) WHERE strpos(lower(cs.content),words.word)>0) AS relevance,
        CASE WHEN cs.source_manifest->>'kind'='OWNER_CONFIRMED_SYNTHESIS_V1' THEN 0 ELSE 1 END AS evidence_preference
      ${allowedScope}
      AND cs.source_seq_end<$4 AND octet_length(cs.content)<=32000
      AND (($6::uuid IS NOT NULL AND cs.id=$6 AND cs.source_manifest->>'kind'='EXTRACTIVE_DIGEST_V1')
        OR ($6::uuid IS NULL AND EXISTS(SELECT 1 FROM unnest($5::text[]) AS words(word)
          WHERE strpos(lower(cs.content),words.word)>0)))
    ), distinct_ranges AS (
      SELECT DISTINCT ON (source_seq_start,source_seq_end) *
      FROM matches ORDER BY source_seq_start,source_seq_end,evidence_preference,relevance DESC,id
    )
    SELECT id,content,source_seq_start,source_seq_end FROM distinct_ranges
    ORDER BY relevance DESC,source_seq_end DESC,evidence_preference,id LIMIT 3
  `,[scope.userId,scope.conversationId,scope.projectId,before,terms,explicit??null]);
  const summaries=rows.map(row=>({proof:{id:row.id,sha256:exactHash(row)},
    text:explicit?row.content:matchingExcerpt(row.content,terms),sourceSeqStart:row.source_seq_start,sourceSeqEnd:row.source_seq_end}));
  if(explicit)return summaries;
  // One long answer may have many matching segments. Reserve at most one
  // slot per source message so it cannot crowd out other relevant turns.
  const {rows:exact}=await db.query<SummaryRow>(`
    WITH matching_sources AS (
      SELECT m.id AS message_id,src.id,src.content,m.seq AS source_seq_start,m.seq AS source_seq_end,
        (SELECT count(*) FROM unnest($5::text[]) word(value)
          WHERE strpos(lower(src.content),word.value)>0) AS relevance
      ${exactSourceScope}
      AND m.seq<$4 AND EXISTS (SELECT 1 FROM unnest($5::text[]) word(value)
        WHERE strpos(lower(src.content),word.value)>0)
    ), strongest_per_message AS (
      SELECT DISTINCT ON (message_id) id,content,source_seq_start,source_seq_end,relevance
      FROM matching_sources
      ORDER BY message_id,relevance DESC,id
    )
    SELECT id,content,source_seq_start,source_seq_end
    FROM strongest_per_message
    ORDER BY relevance DESC,source_seq_end DESC,id LIMIT 3
  `,[scope.userId,scope.conversationId,scope.projectId,before,terms]);
  const sources=exact.map(row=>({proof:{id:row.id,sha256:exactHash(row)},
    text:matchingExcerpt(row.content,terms),sourceSeqStart:row.source_seq_start,sourceSeqEnd:row.source_seq_end}));
  return [...sources,...summaries].slice(0,3);
}

/** Used at the paid permit, after the conversation's existing locks.
 * An edit or invalidation cannot silently substitute another summary. */
export async function verifySummaryRecall(db:AuthSql,scope:Scope,proofs:readonly SummaryProof[]){
  if(!proofs.length)return true;
  const {rows}=await db.query<SummaryRow>(`
    SELECT cs.id,cs.content,cs.source_seq_start,cs.source_seq_end ${allowedScope}
      AND cs.id=ANY($4::uuid[]) FOR SHARE OF cs
  `,[scope.userId,scope.conversationId,scope.projectId,proofs.map(p=>p.id)]);
  if(new Set(proofs.map(p=>p.id)).size!==proofs.length)return false;
  const missing=proofs.filter(proof=>!rows.some(row=>row.id===proof.id));
  if(!missing.length)return proofs.every(proof=>rows.some(row=>row.id===proof.id&&exactHash(row)===proof.sha256));
  const {rows:sources}=await db.query<SummaryRow>(`
    SELECT src.id,src.content,m.seq AS source_seq_start,m.seq AS source_seq_end
    ${exactSourceScope}
    AND src.id=ANY($4::uuid[]) FOR SHARE OF m
  `,[scope.userId,scope.conversationId,scope.projectId,missing.map(p=>p.id)]);
  const candidates=[...rows,...sources];
  return candidates.length===proofs.length&&proofs.every(proof=>candidates.some(row=>row.id===proof.id&&exactHash(row)===proof.sha256));
}
