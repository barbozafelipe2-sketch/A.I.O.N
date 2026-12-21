import {accountMessageAfterResetSql} from "../chat/account-chat-reset.js";
import type {AuthPool} from "../auth/identity.js";

// A corrected memory remains recallable; its old message and direct replies do not.
export const staleAutomaticMemorySql = "(blocked.status IN ('DELETED','REVOKED','SUPERSEDED') OR (blocked.status='ACTIVE' AND blocked.source_kind='OWNER_CORRECTION'))";

// SQL fragments use the fixed messages alias m. Suppression affects automated
// reads only; it neither deletes nor hides the user's visible conversation.
export const liveAutomaticMessageSql = `NOT EXISTS (
  SELECT 1 FROM memories blocked JOIN memory_sources ms
    ON ms.user_id=blocked.user_id AND ms.memory_id=blocked.id
  WHERE blocked.user_id=m.user_id AND blocked.project_id IS NOT DISTINCT FROM m.project_id
    AND ${staleAutomaticMemorySql} AND ms.source_type='MESSAGE'
    AND ms.source_id IN (m.id::text,m.reply_to_id::text)
)`;

export async function verifyAutomaticMessageSources(db:Pick<AuthPool,"query">,
  scope:{userId:string;conversationId:string;projectId:string|null},ids:readonly string[]){
  const distinct=[...new Set(ids)];
  if(!distinct.length)return true;
  const {rows}=await db.query<{id:string}>(`
    SELECT m.id FROM messages m WHERE m.user_id=$1 AND m.conversation_id=$2
      AND m.project_id IS NOT DISTINCT FROM $3::uuid AND m.id=ANY($4::uuid[])
      AND ${liveAutomaticMessageSql} AND ${accountMessageAfterResetSql()}
      AND NOT EXISTS(SELECT 1 FROM messages newer WHERE newer.user_id=m.user_id AND newer.conversation_id=m.conversation_id
        AND newer.project_id IS NOT DISTINCT FROM m.project_id AND newer.revision_of_id IN(m.id,m.reply_to_id))`,[scope.userId,scope.conversationId,scope.projectId,distinct]);
  return rows.length===distinct.length;
}

/** Invalidate derived content in exactly the memory's owner/project scope. */
export async function invalidateMemorySourceSummaries(db:Pick<AuthPool,"query">,
  userId:string,projectId:string|null,memoryId:string){
  await db.query(`
    UPDATE context_summaries cs SET valid=false,content=''
    WHERE cs.user_id=$1 AND cs.project_id IS NOT DISTINCT FROM $2::uuid
      AND EXISTS (SELECT 1 FROM memory_sources src
        WHERE src.user_id=$1 AND src.memory_id=$3 AND src.source_type='MESSAGE'
          AND ((cs.source_manifest->'messageIds') ? src.source_id OR EXISTS (
            SELECT 1 FROM messages reply WHERE reply.user_id=cs.user_id
              AND reply.conversation_id=cs.conversation_id
              AND reply.project_id IS NOT DISTINCT FROM cs.project_id
              AND reply.reply_to_id::text=src.source_id
              AND (cs.source_manifest->'messageIds') ? reply.id::text)))
  `,[userId,projectId,memoryId]);
}
