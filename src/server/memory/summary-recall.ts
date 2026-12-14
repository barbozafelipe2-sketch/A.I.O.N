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
    AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.id=$3 AND p.user_id=cs.user_id AND p.status='ACTIVE'))
`;
type Scope={userId:string;conversationId:string;projectId:string|null};
const termsOf=(query:string)=>[...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[])]
  .filter(term=>term.length>=4&&!boring.has(term)).slice(0,12);
const boring=new Set(["what","when","where","about","from","please","remember","could","would","tell","summarize",
  "qual","quando","onde","sobre","aquela","aquele","lembra","resume","recupera","histórico","historico","conversa","falamos"]);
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
  return rows.map(row=>({proof:{id:row.id,sha256:exactHash(row)},
    text:row.content,sourceSeqStart:row.source_seq_start,sourceSeqEnd:row.source_seq_end}));
}

/** Used at the paid permit, after the conversation's existing locks.
 * An edit or invalidation cannot silently substitute another summary. */
export async function verifySummaryRecall(db:AuthSql,scope:Scope,proofs:readonly SummaryProof[]){
  if(!proofs.length)return true;
  const {rows}=await db.query<SummaryRow>(`
    SELECT cs.id,cs.content,cs.source_seq_start,cs.source_seq_end ${allowedScope}
      AND cs.id=ANY($4::uuid[]) FOR SHARE OF cs
  `,[scope.userId,scope.conversationId,scope.projectId,proofs.map(p=>p.id)]);
  return rows.length===proofs.length&&proofs.every(proof=>rows.some(row=>row.id===proof.id&&exactHash(row)===proof.sha256));
}
