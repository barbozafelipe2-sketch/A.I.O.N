import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuthClient, AuthPool } from "../auth/identity.js";
import {historyOperation,historyObjective,historyCriterion} from "./history-contract.js";
import { evaluateLocalCondition, type ConditionState } from "./local-condition-policy.js";

export const conditionObjective = "Record a local routine completion threshold";
export const conditionCriterion = "Record one verified threshold transition";
export const conditionIntent = z.object({
  kind: z.literal("CONDITION"), enabled: z.literal(true), budgetMicrousd: z.literal(0),
  scope: z.object({read:z.literal(true)}).strict(),
  objective:z.literal(conditionObjective), acceptanceCriteria:z.tuple([z.literal(conditionCriterion)]),
  condition:z.object({
    source:z.literal("VERIFIED_SCHEDULED_COMPLETION_COUNT"),
    routineId:z.string().uuid(),
    operator:z.literal("GTE"),
    threshold:z.number().int().min(1).max(100_000),
  }).strict(),
}).strict();
type Locked={id:string;name:string;revision:string;schedule_version:number;approval_ref:string;spec:unknown};

/** Internal Phase 04 admission, not mounted to HTTP or the hosted scheduler.
 * Evidence is read inside the transaction, never accepted from a caller.
 */
export async function claimLocalCondition(pool:AuthPool,owner:string,routine:string) {
  const db=await pool.connect();
  try {
    await db.query("BEGIN");
    const stop=async()=>{await db.query("ROLLBACK");return null;};
    const {rows:[row]}=await db.query<Locked>(`
      SELECT r.id,r.name,v.id AS revision,r.schedule_version,v.approval_ref,v.spec
      FROM routines r
      JOIN users u ON u.id=r.user_id AND u.status='ACTIVE'
      JOIN system_controls c ON c.user_id=r.user_id AND c.dispatch_enabled
      JOIN routine_versions v ON v.user_id=r.user_id AND v.routine_id=r.id
        AND v.version_no=r.schedule_version AND v.spec=r.spec AND v.scope_snapshot=r.scope
      JOIN approvals a ON a.id=v.approval_ref AND a.user_id=r.user_id
        AND a.action='ROUTINE_ACTIVATE' AND a.resource=v.id::text AND a.params_hash=v.spec_hash
        AND v.spec_hash=encode(sha256(convert_to(v.spec::text,'UTF8')),'hex')
        AND a.status='APPROVED' AND a.approved_at<=statement_timestamp()
        AND a.expires_at>statement_timestamp() AND a.consumed_at IS NULL
        AND a.max_cost_microusd=0 AND a.consumed_cost_microusd=0
        AND a.consumed_dispatches<a.max_dispatches
      WHERE r.user_id=$1 AND r.id=$2 AND r.enabled AND r.project_id IS NULL
        AND r.budget_microusd=0 AND r.next_due_at IS NULL AND r.spec->'scope'=r.scope
      FOR UPDATE OF r FOR SHARE OF u,c,v,a`,[owner,routine]);
    if(!row) return await stop();
    const parsed=conditionIntent.safeParse(row.spec);
    if(!parsed.success || parsed.data.condition.routineId===routine) return await stop();
    const spec=parsed.data;
    const {rows:[seen]}=await db.query<{count:number}>(`
      SELECT (SELECT count(*)::int FROM (
        SELECT o.id FROM occurrences o
        JOIN tasks t ON t.id=o.task_id AND t.user_id=o.user_id AND t.kind='ROUTINE_OCCURRENCE'
          AND t.status='COMPLETED' AND t.project_id IS NULL
        JOIN audit_events e ON e.user_id=o.user_id AND e.resource_id=t.id::text AND e.id::text=t.result_ref
          AND e.event_type='ROUTINE_COUNT_RESULT'
        WHERE o.user_id=s.user_id AND o.routine_id=s.id AND o.occurrence_kind='SCHEDULED'
          AND o.status='COMPLETED' LIMIT 100001
      ) completed) AS count
      FROM routines s WHERE s.user_id=$1 AND s.id=$2 AND s.project_id IS NULL
        AND s.budget_microusd=0`,[owner,spec.condition.routineId]);
    if(!seen || seen.count>100_000) return await stop();

    const {rows:[saved]}=await db.query<{sample_count:number;matched:boolean;transition_seq:number}>(`
      SELECT sample_count,matched,transition_seq FROM routine_condition_states
      WHERE user_id=$1 AND routine_id=$2 AND routine_version_id=$3`,[owner,row.id,row.revision]);
    const previous:ConditionState|null=saved?
      {value:saved.sample_count,sourceVersion:saved.sample_count,matched:saved.matched,
        transitionSeq:saved.transition_seq}:null;
    const result=evaluateLocalCondition({operator:spec.condition.operator,valueKind:"number",
      value:spec.condition.threshold},previous,
      {kind:"VERIFIED",value:seen.count,sourceVersion:seen.count});
    if(!result.state || result.state===previous) return await stop();
    await db.query(`INSERT INTO routine_condition_states
      (user_id,routine_id,routine_version_id,sample_count,matched,transition_seq) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT (user_id,routine_id,routine_version_id) DO UPDATE SET
      sample_count=EXCLUDED.sample_count,matched=EXCLUDED.matched,transition_seq=EXCLUDED.transition_seq`,
      [owner,row.id,row.revision,result.state.sourceVersion,result.state.matched,result.state.transitionSeq]);
    let admitted=null;
    if(result.emission!==null) {
      const occurrenceId=randomUUID(),taskId=randomUUID();
      const identity=row.revision+":"+result.emission;
      const key=row.id+":CONDITION:"+identity;
      await db.query(`INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,authorized_scope,status,eligible_wait_since)
        VALUES($1,$2,'ROUTINE_OCCURRENCE',$3,$4,$5::jsonb,$6::jsonb,'QUEUED',now())`,
      [taskId,owner,row.name,spec.objective,JSON.stringify(spec.acceptanceCriteria),JSON.stringify(spec.scope)]);
      await db.query(`INSERT INTO occurrences(id,user_id,routine_id,routine_version_id,schedule_version,
        scheduled_for,time_identity,occurrence_kind,occurrence_key,status,task_id)
        VALUES($1,$2,$3,$4,$5,statement_timestamp(),$6,'CONDITION',$7,'QUEUED',$8)`,
      [occurrenceId,owner,row.id,row.revision,row.schedule_version,identity,key,taskId]);
      await db.query(`INSERT INTO task_events(user_id,task_id,event_seq,event_type,to_status,actor_type,reason_code,evidence_ref)
        VALUES($1,$2,1,'TASK_QUEUED','QUEUED','SYSTEM','ROUTINE_CONDITION',$3)`,[owner,taskId,occurrenceId]);
      await db.query(`INSERT INTO outbox(user_id,event_type,aggregate_id,event_key,payload)
        VALUES($1,'ROUTINE_OCCURRENCE_QUEUED',$2,$3,$4::jsonb)`,
      [owner,taskId,key,JSON.stringify({taskId,occurrenceId,approvalId:row.approval_ref,
        routineVersionId:row.revision,projection:{transition:result.emission}})]);
      admitted={taskId,occurrenceId};
    }
    const live=await db.query("SELECT id FROM approvals WHERE id=$1 AND expires_at>clock_timestamp()",[row.approval_ref]);
    if(!live.rows.length) return await stop();
    await db.query("COMMIT");
    return {status:result.status,admitted};
  }catch(error){
    await db.query("ROLLBACK").catch(()=>undefined);
    throw error;
  }finally{db.release();}
}

// Called by the existing control transaction after it locks the condition
// routine. Both immutable revisions and live grants remain locked until commit.
export async function canEnableLocalCondition(db:AuthClient,owner:string,routine:string) {
  const readGrant=(id:string,source:boolean)=>db.query<{spec:unknown;approval:string}>(`
    SELECT v.spec,a.id AS approval FROM routines r
    JOIN users u ON u.id=r.user_id AND u.status='ACTIVE'
    JOIN system_controls c ON c.user_id=r.user_id AND c.dispatch_enabled
    JOIN routine_versions v ON v.user_id=r.user_id AND v.routine_id=r.id
      AND v.version_no=r.schedule_version AND v.spec=r.spec AND v.scope_snapshot=r.scope
    JOIN approvals a ON a.id=v.approval_ref AND a.user_id=r.user_id
      AND a.action='ROUTINE_ACTIVATE' AND a.resource=v.id::text AND a.params_hash=v.spec_hash
      AND v.spec_hash=encode(sha256(convert_to(v.spec::text,'UTF8')),'hex')
      AND a.status='APPROVED' AND a.approved_at<=clock_timestamp()
      AND a.expires_at>clock_timestamp() AND a.consumed_at IS NULL
      AND a.max_cost_microusd=0 AND a.consumed_cost_microusd=0
      AND a.consumed_dispatches<a.max_dispatches
    WHERE r.user_id=$1 AND r.id=$2 AND r.project_id IS NULL AND r.budget_microusd=0
      AND r.scope='{"read":true}'::jsonb AND v.spec->'scope'=r.scope
      AND ($3::boolean OR r.next_due_at IS NULL)
    FOR SHARE OF r,u,c,v,a`,[owner,id,source]);
  const {rows:[target]}=await readGrant(routine,false);
  if(!target) return false;
  const parsed=conditionIntent.safeParse(target.spec);
  if(!parsed.success) return false;
  const sourceId=parsed.data.condition.routineId;
  if(sourceId===routine) return false;
  const {rows:[source]}=await readGrant(sourceId,true);
  if(!source || !verifiedHistorySource.safeParse(source.spec).success) return false;
  const {rows:[live]}=await db.query<{valid:boolean}>(`SELECT count(*)=2 AS valid
    FROM approvals WHERE id IN ($1,$2) AND expires_at>clock_timestamp()`,[target.approval,source.approval]);
  return live?.valid===true;
}

const verifiedHistorySource=z.object({
  kind:z.enum(["ONCE","INTERVAL","DAILY","WEEKLY","MONTHLY"]),
  enabled:z.literal(true),budgetMicrousd:z.literal(0),
  operation:z.literal(historyOperation),objective:z.literal(historyObjective),
  acceptanceCriteria:z.tuple([z.literal(historyCriterion)]),
});
