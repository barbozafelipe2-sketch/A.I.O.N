import type {AuthPool} from "../auth/identity.js";
import {capabilityAvailability,type CapabilityId} from "./availability.js";
type ObservationRow={capability_id:"chat.runtime"|"web.search";outcome:"SUCCESS"|"FAILURE";observed_at:Date;reason_code:string|null;latency_ms:string|null;cost_microusd:string|null};
function nonnegative(value:string|null){
  if(value===null)return null;
  const number=Number(value);
  return Number.isSafeInteger(number)&&number>=0?number:null;
}
/** Local historical observations, never a paid or live provider probe. */
export async function capabilityDiagnostics(db:Pick<AuthPool,"query">,userId:string,modelId:string|undefined,env:Record<string,string|undefined>=process.env){
  const {rows}=await db.query<ObservationRow>(`
    WITH categories(capability_id,kind) AS (VALUES ('chat.runtime','CHAT'),('web.search','PUBLIC_SEARCH')),
    outcomes(outcome) AS (VALUES ('SUCCESS'),('FAILURE'))
    SELECT c.capability_id,x.outcome,t.updated_at AS observed_at,t.reason_code,
      CASE WHEN a.first_dispatch IS NOT NULL AND a.last_finish>=a.first_dispatch
        THEN floor(extract(epoch FROM a.last_finish-a.first_dispatch)*1000)::bigint::text END AS latency_ms,
      (SELECT sum(l.amount_microusd)::text FROM cost_ledger l JOIN operations o ON o.user_id=l.user_id AND o.id=l.operation_id
        WHERE o.user_id=t.user_id AND o.task_id=t.id AND l.entry_type='CHARGE') AS cost_microusd
    FROM categories c CROSS JOIN outcomes x CROSS JOIN LATERAL (
      SELECT t.* FROM tasks t WHERE t.user_id=$1 AND t.kind=c.kind AND t.project_id IS NULL AND t.root_task_id IS NULL AND (
        (x.outcome='SUCCESS' AND t.status='COMPLETED' AND t.result_ref IS NOT NULL AND
          (c.kind='PUBLIC_SEARCH' OR EXISTS(SELECT 1 FROM messages m WHERE m.user_id=t.user_id AND m.id::text=t.result_ref
            AND m.conversation_id=t.conversation_id AND m.reply_to_id=t.source_message_id
            AND m.project_id IS NULL AND m.role='ASSISTANT' AND m.status='COMPLETE')))
        OR (x.outcome='FAILURE' AND t.status IN ('FAILED','BLOCKED','PARTIAL','RECONCILING')))
      ORDER BY t.updated_at DESC,t.id DESC LIMIT 1
    ) t LEFT JOIN LATERAL (
      SELECT min(a.dispatch_started_at) AS first_dispatch,max(a.finished_at) AS last_finish
      FROM operation_attempts a JOIN operations o ON o.user_id=a.user_id AND o.id=a.operation_id
      WHERE o.user_id=t.user_id AND o.task_id=t.id AND a.dispatch_started_at IS NOT NULL
    ) a ON true`,[userId]);
  const observation=(id:CapabilityId,outcome:ObservationRow["outcome"])=>{
    const row=rows.find(r=>r.capability_id===id&&r.outcome===outcome);
    return row?{observedAt:row.observed_at.toISOString(),reason:row.reason_code&&/^[A-Z_0-9]{1,64}$/.test(row.reason_code)?row.reason_code:null,
      executionLatencyMs:nonnegative(row.latency_ms),recordedChargeMicrousd:nonnegative(row.cost_microusd)}:null;
  };
  return capabilityAvailability(modelId,env).map(item=>{
    const lastSuccess=observation(item.id,"SUCCESS"),lastFailure=observation(item.id,"FAILURE");
    return {...item,lastSuccess,lastFailure,runtimeEvidence:lastSuccess||lastFailure?"PERSISTED_HISTORY":"NOT_PROBED",
      configuredModelId:item.id==="chat.runtime"?modelId??null:null,deployCommit:/^[a-f0-9]{7,64}$/i.test(env.COMMIT_REF??"")?env.COMMIT_REF:null};
  });
}
