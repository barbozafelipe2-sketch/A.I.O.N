import {accountResetCutoffSql} from "../chat/account-chat-reset.js";

/** SQL fragments for trusted internal aliases only. The server stamps new
 * ordinary requests; historical holds always keep their original lock. */
export const plainChatLaneVersion = "plain-chat-v1";
export function isPlainChatSql(t: "t"|"scope"|"held" = "t") {
  return `(${t}.kind='CHAT' AND ${t}.project_id IS NULL AND ${t}.root_task_id IS NULL
    AND ${t}.conversation_id IS NOT NULL AND COALESCE(${t}.acceptance->>'chatLaneVersion'='${plainChatLaneVersion}',false))`;
}
function generationSql(t:"t"|"scope"|"held"="t"){
  return `COALESCE((${t}.acceptance->>'accountChatResetAfter')::int,0)`;
}
export function legacyBrainLockSql(t: "t"|"scope"|"held" = "t") {
  return `CASE WHEN ${isPlainChatSql(t)} THEN 'chat:'||${t}.conversation_id::text||CASE WHEN ${generationSql(t)}>0 THEN ':'||${generationSql(t)}::text ELSE '' END ELSE 'brain' END`;
}

// New permits use a task-local model fence. Reconciliation may also find an
// existing conversation fence, but only when the exact operation still owns it.
export function brainLockSql(t: "t"|"scope"|"held" = "t") {
  return `CASE WHEN ${isPlainChatSql(t)} THEN 'chat-turn:'||${t}.id::text ELSE 'brain' END`;
}

function browserReadSql(alias:"earlier"|"held"){
  return `COALESCE(${alias}.acceptance->>'chatBrowserActive' IN ('PAGE_REQUESTED','SEARCH_INSUFFICIENT'),false)
    AND ${alias}.status='RUNNING' AND ${alias}.lease_until>clock_timestamp()
    AND ${alias}.project_id IS NULL AND ${alias}.root_task_id IS NULL
    AND COALESCE(${alias}.acceptance->>'chatLaneVersion'='${plainChatLaneVersion}',false)`;
}

/** Check the oldest live user request in this specific personal thread. Plain
 * turns must not overtake pre-rollout turns in the same history; see also
 * claim's transaction lock. Project histories and mission children differ. */
export const plainChatOrderSql = `(NOT (${isPlainChatSql()} OR
  (t.kind='CHAT' AND t.project_id IS NULL AND t.root_task_id IS NULL AND EXISTS(
    SELECT 1 FROM tasks scope WHERE scope.user_id=t.user_id AND scope.conversation_id=t.conversation_id AND ${isPlainChatSql("scope")})))
  OR NOT EXISTS(
    SELECT 1 FROM tasks earlier JOIN messages source ON source.user_id=earlier.user_id
      AND source.id=earlier.source_message_id AND source.conversation_id=earlier.conversation_id
    JOIN messages current ON current.user_id=t.user_id AND current.id=t.source_message_id
      AND current.conversation_id=t.conversation_id
    WHERE earlier.user_id=t.user_id AND earlier.conversation_id=t.conversation_id AND earlier.id<>t.id
      AND earlier.kind='CHAT' AND earlier.project_id IS NULL AND earlier.root_task_id IS NULL
      AND earlier.status IN ('QUEUED','RUNNING','RECONCILING','WAITING_BUDGET','WAITING_APPROVAL','WAITING_EXTERNAL','PAUSED')
      AND NOT (${isPlainChatSql()} AND earlier.kind='CHAT'
        AND COALESCE(earlier.acceptance->>'chatLaneVersion'='plain-chat-v1',false)
        AND earlier.status='RECONCILING'
        AND COALESCE(earlier.reason_code IN ('EFFECT_UNCERTAIN','EFFECT_RECONCILIATION_REQUIRED'),false)
        AND (earlier.lease_until IS NULL OR earlier.lease_until<=clock_timestamp())
        AND NOT EXISTS(SELECT 1 FROM steps active WHERE active.user_id=earlier.user_id
          AND active.task_id=earlier.id AND active.lease_until>clock_timestamp()))
      AND NOT (${isPlainChatSql()} AND ${browserReadSql("earlier")})
      AND source.seq<current.seq AND source.seq>${generationSql()}
  ))`;

/** Legacy scheduling remains selective; ordinary chat's reserve and ledger
 * still share the same owner budget, not a second database or queue. */
export const chatReadySql = `(t.project_id IS NOT NULL OR t.root_task_id IS NOT NULL OR
  ${generationSql()}=${accountResetCutoffSql("t.user_id","t.conversation_id")}) AND (
  (${isPlainChatSql()} AND NOT EXISTS(SELECT 1 FROM execution_locks l
    WHERE l.lock_name=(${brainLockSql()}) AND l.owner IS NOT NULL))
  OR (NOT ${isPlainChatSql()} AND EXISTS(SELECT 1 FROM execution_locks l
    WHERE l.lock_name='brain' AND l.owner IS NULL))
) AND NOT EXISTS(
  SELECT 1 FROM tasks held WHERE held.user_id=t.user_id AND held.id<>t.id AND held.kind='CHAT'
    AND held.status='RUNNING' AND held.lease_until>clock_timestamp()
    AND NOT (${isPlainChatSql()} AND ${browserReadSql("held")})
    AND ((${brainLockSql("held")})=(${brainLockSql()}) OR
      (${isPlainChatSql()} AND held.conversation_id=t.conversation_id
        AND ${generationSql("held")}=${generationSql()}))
) AND ${plainChatOrderSql}`;
