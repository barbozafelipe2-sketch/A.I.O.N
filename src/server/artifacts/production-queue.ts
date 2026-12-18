import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuthPool } from "../auth/identity.js";
import { GOOGLE_ISSUER } from "../auth/oidc.js";
import { documentMissionEnabled } from "../chat/document-mission.js";
import { productionQueueEnabled } from "./flags.js";
import { advanceProduction, submission } from "./delivery.js";
import { assertCurrentChatProductionSource } from "./chat-production-source.js";
import { chatDocumentParagraphsV1 } from "./chat-document-paragraphs.js";
import { readChatExportText } from "./chat-export-text.js";

type Submission = z.infer<typeof submission>;
const chatDocumentV1 = z.object({
  kind:z.enum(["pdf","docx"]),
  source:z.object({
    conversationId:z.string().uuid(),messageId:z.string().uuid(),taskId:z.string().uuid(),
    generationId:z.string().uuid(),version:z.number().int().positive(),
  }).strict(),
}).strict();

/**
 * Durable production queue (Fase 07): the missing driver between
 * invocations. Until now a production only advanced while a caller held
 * the request open — produce() checkpoints every step, but the resume
 * depended on the client resubmitting the same input. This queue stores
 * the validated submission in the outbox (same table, claim discipline
 * and retry budget as the chat export consumer) and lets the routine
 * sweep advance a bounded number of steps per claim, so a long document
 * is produced incrementally across invocations with no resubmission.
 *
 * The payload is the submission itself, so it is size-capped: oversized
 * productions keep the synchronous route, where the client holds the
 * input and resubmits on retry. Only a reference is never enough here —
 * unlike a chat answer, a production input has no other durable home
 * before its first checkpoint exists.
 */
export const PRODUCE_PAYLOAD_MAX = 1_000_000;
export const PRODUCE_STEPS_PER_CLAIM = 8;
export const MAX_FAILED_CLAIMS = 4;
// The plan itself is bounded (planProduction permits at most 128 steps).
// delivery_count stays monotonic; it is a fence, not the failure budget.
export const MAX_TOTAL_CLAIMS = 128 + MAX_FAILED_CLAIMS;

// Shared with the read-only chat receipt projection; alias o is the outbox row.
export const productionAttemptsChargedSql = `CASE
      WHEN o.payload->>'productionAttemptsCharged' ~ '^[0-4]$' THEN (o.payload->>'productionAttemptsCharged')::integer
      WHEN o.payload ? 'productionAttemptsCharged' THEN ${MAX_FAILED_CLAIMS}
      ELSE o.delivery_count END`;

export function productionEventKey(user: string, input: Submission): string {
  const inputHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  return ["F07P", user, input.id, inputHash].join(":");
}

/** Record a production for the sweep. Returns false when dispatch is
 * disabled for the owner (same gate as the chat export enqueue). */
export async function enqueueProduction(pool: AuthPool, user: string, raw: unknown): Promise<boolean> {
  const input = submission.parse(raw);
  const payload = JSON.stringify({ submission: input });
  if (Buffer.byteLength(payload, "utf8") > PRODUCE_PAYLOAD_MAX) throw Error("PRODUCE_PAYLOAD_TOO_LARGE");
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO outbox(user_id,event_type,aggregate_id,event_key,payload)
     SELECT $1,'ARTIFACT_PRODUCE',$2,$3,$4::jsonb FROM system_controls WHERE user_id=$1 AND dispatch_enabled
     ON CONFLICT(event_key) DO NOTHING RETURNING id`,
    [user, randomUUID(), productionEventKey(user, input), payload],
  );
  return rows.length === 1;
}

type Claim = {
  id: string; user_id: string; aggregate_id: string; delivery_count: number;
  payload: { submission?: unknown; chatDocumentV1?: unknown };
};

// One production per sweep claim, a bounded number of steps per claim.
// A production still PENDING after its last claim stays STAGING with the
// reason recorded — never published, never marked ready.
export async function consumeProduction(pool: AuthPool, ownerSub: string) {
  const general=productionQueueEnabled();
  if ((!general&&!documentMissionEnabled()) || !ownerSub.trim()) return;
  const { rows: [claim] } = await pool.query<Claim>(`WITH candidate AS (
    SELECT o.id, retries.charged FROM outbox o JOIN users u ON u.id=o.user_id AND u.status='ACTIVE'
    CROSS JOIN LATERAL (SELECT ${productionAttemptsChargedSql} AS charged) AS retries
    JOIN system_controls c ON c.user_id=u.id AND c.dispatch_enabled
    WHERE u.google_issuer=$1 AND u.google_sub=$2 AND o.event_type='ARTIFACT_PRODUCE'
      AND ($3::boolean OR (o.payload->'chatDocumentV1'->>'kind'='pdf' AND NOT (o.payload ? 'submission')))
      AND o.published_at IS NULL AND o.available_at<=now() AND retries.charged<${MAX_FAILED_CLAIMS} AND o.delivery_count<${MAX_TOTAL_CLAIMS}
      AND (o.claimed_until IS NULL OR o.claimed_until<=now())
    ORDER BY o.available_at,o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED)
    UPDATE outbox o SET delivery_count=delivery_count+1,claimed_until=now()+interval '3 minutes',
      payload=o.payload||jsonb_build_object('productionAttemptsCharged', candidate.charged+1)
    FROM candidate WHERE o.id=candidate.id RETURNING o.id,o.user_id,o.aggregate_id,o.delivery_count,o.payload`,
    [GOOGLE_ISSUER, ownerSub,general]);
  if (!claim) return;
  const { user_id: user, delivery_count: attempt } = claim;
  try {
    const reference=claim.payload.chatDocumentV1===undefined?null:chatDocumentV1.parse(claim.payload.chatDocumentV1);
    const assertLease=async(db:Awaited<ReturnType<AuthPool["connect"]>>)=>{
      if(reference)await assertCurrentChatProductionSource(db,user,reference.source);
      const live=await db.query(
        "SELECT o.id FROM outbox o JOIN system_controls c ON c.user_id=o.user_id AND c.dispatch_enabled WHERE o.id=$1 AND o.user_id=$2 AND o.delivery_count=$3 AND o.claimed_until>clock_timestamp() AND o.published_at IS NULL FOR UPDATE OF o",
        [claim.id,user,attempt]);
      if(!live.rows.length)throw Error("ARTIFACT_PRODUCTION_LEASE_LOST");
    };
    let input:Submission;
    if(reference){
      if(claim.payload.submission!==undefined)throw Error("ARTIFACT_PRODUCTION_AMBIGUOUS_INPUT");
      // Resolve only the original version, under the same lock order as
      // delivery. No provider call or Blob I/O happens in this transaction.
      const db=await pool.connect();
      try{
        await db.query("BEGIN");
        await assertLease(db);
        const {source,kind}=reference;
        const text=await readChatExportText(db,user,source.messageId,source.generationId,null);
        input=submission.parse({id:claim.aggregate_id,taskRef:source.taskId,kind,source:"generate",
          name:"AION-"+source.messageId+"."+kind,value:chatDocumentParagraphsV1(text)});
        await db.query("COMMIT");
      }catch(error){await db.query("ROLLBACK").catch(()=>undefined);throw error;}
      finally{db.release();}
    }else input=submission.parse(claim.payload.submission);
    const result = await advanceProduction(pool, user, input, PRODUCE_STEPS_PER_CLAIM, {
      assert:assertLease,
      async creditCheckpoint(db) {
        // A crash after this commit keeps the credit; before it, the
        // provisional debit remains. Several checkpoints earn one credit.
        await db.query(
          "UPDATE outbox SET payload=payload||jsonb_build_object('productionAttemptsCharged',(payload->>'productionAttemptsCharged')::integer-1,'productionProgressFence',$3::integer) WHERE id=$1 AND user_id=$2 AND delivery_count=$3 AND (payload->>'productionProgressFence') IS DISTINCT FROM $3::text",
          [claim.id,user,attempt]);
      },
    });
    if (result.status === "DONE") {
      await pool.query(`UPDATE outbox SET claimed_until=NULL,published_at=now(),last_error=NULL
        WHERE id=$1 AND user_id=$2 AND delivery_count=$3`, [claim.id, user, attempt]);
    } else {
      await pool.query("UPDATE outbox SET claimed_until=NULL,available_at=now(),last_error='ARTIFACT_PRODUCTION_PENDING' WHERE id=$1 AND user_id=$2 AND delivery_count=$3",
        [claim.id,user,attempt]);
    }
  } catch {
    await pool.query(`UPDATE outbox SET claimed_until=NULL,available_at=now()+interval '5 minutes',
      last_error='ARTIFACT_PRODUCTION_INCOMPLETE' WHERE id=$1 AND user_id=$2 AND delivery_count=$3`,
      [claim.id, user, attempt]);
  }
}
