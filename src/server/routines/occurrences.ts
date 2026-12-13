import type {AuthPool} from "../auth/identity.js";

// Cursor lookup stays in PostgreSQL to preserve sub-millisecond precision.
export async function occurrencePage(pool:AuthPool,owner:string,routine:string,before:string|null){
  const {rows}=await pool.query<{id:string}>(`
    SELECT o.id,o.occurrence_kind AS kind,o.scheduled_for AS "scheduledFor",o.status,
      o.schedule_version AS "scheduleVersion",e.occurred_at AS "completedAt",e.safe_metadata->>'count' AS count
    FROM occurrences o JOIN routines r ON r.id=o.routine_id AND r.user_id=o.user_id
    LEFT JOIN tasks t ON t.id=o.task_id AND t.user_id=o.user_id AND t.kind='ROUTINE_OCCURRENCE'
    LEFT JOIN audit_events e ON e.user_id=o.user_id AND e.resource_id=t.id::text AND e.id::text=t.result_ref
      AND e.event_type='ROUTINE_COUNT_RESULT' AND t.status='COMPLETED' AND o.status='COMPLETED'
    WHERE o.user_id=$1 AND o.routine_id=$2 AND r.project_id IS NULL AND r.budget_microusd=0
      AND ($3::uuid IS NULL OR (o.scheduled_for,o.id)<(
        SELECT c.scheduled_for,c.id FROM occurrences c WHERE c.user_id=$1 AND c.routine_id=$2 AND c.id=$3))
    ORDER BY o.scheduled_for DESC,o.id DESC LIMIT 11`,[owner,routine,before]);
  return {items:rows.slice(0,10),next:rows.length>10?rows[9]!.id:null};
}
