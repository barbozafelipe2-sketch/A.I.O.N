import type {AuthPool} from "../auth/identity.js";

// SQL fragments use the fixed messages alias m. Revocation affects automated
// reads only; it neither deletes nor hides the user's visible conversation.
export const liveAutomaticMessageSql = `NOT EXISTS (
  SELECT 1 FROM memories blocked JOIN memory_sources ms
    ON ms.user_id=blocked.user_id AND ms.memory_id=blocked.id
  WHERE blocked.user_id=m.user_id AND blocked.project_id IS NOT DISTINCT FROM m.project_id
    AND blocked.status IN ('DELETED','REVOKED') AND ms.source_type='MESSAGE'
    AND ms.source_id IN (m.id::text,m.reply_to_id::text)
)`;

export async function verifyAutomaticMessageSources(db:Pick<AuthPool,"query">,
  scope:{userId:string;conversationId:string;projectId:string|null},ids:readonly string[]){
  const distinct=[...new Set(ids)];
  if(!distinct.length)return true;
  const {rows}=await db.query<{id:string}>(`
    SELECT m.id FROM messages m WHERE m.user_id=$1 AND m.conversation_id=$2
      AND m.project_id IS NOT DISTINCT FROM $3::uuid AND m.id=ANY($4::uuid[])
      AND ${liveAutomaticMessageSql}`,[scope.userId,scope.conversationId,scope.projectId,distinct]);
  return rows.length===distinct.length;
}
