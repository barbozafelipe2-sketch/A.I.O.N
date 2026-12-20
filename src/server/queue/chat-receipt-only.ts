import {brainLockSql,legacyBrainLockSql} from "./plain-chat-lane.js";
import type {AuthPool} from "../auth/identity.js";
import {DurableDispatch} from "../budget/durable-dispatch.js";
import type {DurableJournal,JournalEntry} from "../journal/journal.js";

type Journal=DurableJournal&{getReceipt(operationId:string,attemptNo:number):Promise<JournalEntry|null>};

/** Rare recovery when independent accounting proof survives but the staged
 * response does not. This does not retry the request or manufacture an answer.
 * A missing or uncertain receipt never releases the model lock. */
export async function settleHeldChatReceiptOnly(pool:AuthPool,journal:Journal,userId:string,lockName="brain"){
  const {rows}=await pool.query<{operationId:string;reservationId:string;taskId:string;conversationId:string}>(`
    SELECT o.id AS "operationId",r.id AS "reservationId",t.id AS "taskId",t.conversation_id AS "conversationId"
    FROM execution_locks l
    JOIN operations o ON l.owner=o.id::text AND o.user_id=$1
    JOIN tasks t ON t.user_id=o.user_id AND t.id=o.task_id
    JOIN system_controls c ON c.user_id=t.user_id AND c.dispatch_enabled
    JOIN steps s ON s.user_id=o.user_id AND s.task_id=t.id AND s.id=o.step_id
    JOIN plan_versions p ON p.user_id=t.user_id AND p.task_id=t.id AND p.id=s.plan_version_id AND p.version_no=t.active_plan_version
    JOIN budget_reservations r ON r.user_id=o.user_id AND r.operation_id=o.id AND r.status='UNCERTAIN' AND r.attempt_no=1
    JOIN operation_attempts a ON a.user_id=o.user_id AND a.operation_id=o.id AND a.reservation_id=r.id
      AND a.status='UNCERTAIN' AND a.attempt_no=r.attempt_no AND a.dispatch_started_at IS NOT NULL
    WHERE l.lock_name=$2 AND l.lock_name IN ((${brainLockSql()}),(${legacyBrainLockSql()})) AND (l.lease_until IS NULL OR l.lease_until<=clock_timestamp())
      AND t.conversation_id IS NOT NULL AND t.kind='CHAT' AND t.project_id IS NULL AND t.root_task_id IS NULL AND t.status='RECONCILING'
      AND (t.lease_until IS NULL OR t.lease_until<=clock_timestamp()) AND t.pause_requested_at IS NULL
      AND o.tool_id='brain.generate' AND o.status='UNCERTAIN'
      AND s.kind='COGNITIVE' AND s.status='RECONCILING' AND (s.lease_until IS NULL OR s.lease_until<=clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM checkpoints cp WHERE cp.user_id=t.user_id AND cp.task_id=t.id AND cp.step_id=s.id)
    LIMIT 2
  `,[userId,lockName]);
  const ref=rows[0];
  if(rows.length!==1||!ref)return false;
  // No external/model call: this reads the already-written independent
  // journal. DurableDispatch revalidates hashes, exact operation, attempt and
  // reservation, price, ledger idempotency and current lock under transaction.
  const receipt=await journal.getReceipt(ref.operationId,1);
  if(!receipt || (receipt.state!=="CONFIRMED"&&
    (receipt.state!=="UNCERTAIN"||!(await journal.getLateReceipt?.(ref.operationId,1)))))return false;
  await new DurableDispatch(pool,journal).settle({operationId:ref.operationId,reservationId:ref.reservationId,userId,attemptNo:1},
    {taskId:ref.taskId,conversationId:ref.conversationId});
  return true;
}
