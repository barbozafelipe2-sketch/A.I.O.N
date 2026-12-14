import {canEnableLocalCondition} from "./claim-local-condition.js";
import {civilWindow,projectExpiredCivilPrefix} from "./civil-window.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {historyOperation,historyObjective,historyCriterion} from "./history-contract.js";
import type { AuthClient,AuthPool } from "../auth/identity.js";
import { nextUtcRoutineOccurrence, projectExpiredUtcPrefix } from "./schedule-calculator.js";
import { classifyLateOccurrenceWindow, planCoalescedOccurrence, MAX_LATE_POLICY_WINDOW_SIZE } from "./late-occurrence-policy.js";

const intent = z.object({
  enabled: z.literal(true), objective: z.string().trim().min(1),
  acceptanceCriteria: z.array(z.string().trim().min(1)).min(1),
  scope: z.record(z.string(),z.unknown()), latePolicy: z.enum(["SKIP","CATCH_UP_BOUNDED","COALESCE"]),
  maxLatenessSeconds: z.number().int().nonnegative(), maxCatchUp: z.number().optional(),
  budgetMicrousd: z.literal(0).optional(),
}).passthrough();

type Locked = { version:number; id:string; name:string; spec:unknown; revision:string; approval_ref:string; schedule_version:number;
  due:Date; observed:Date };

/** Internal admission only. No provider, worker dispatch or external effects.
 * A caller supplies an authenticated owner and candidate ID, never a clock or spec. */
export async function claimDue(pool:AuthPool, owner:string, routine:string,
  options:Readonly<{allowCoalescing?: true}> = {}) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const {rows:[row]} = await db.query<Locked>(`
      ${authorizedRoutine}
      AND r.enabled AND r.next_due_at<=statement_timestamp()
      FOR UPDATE OF r SKIP LOCKED FOR SHARE OF u,c,v,a SKIP LOCKED`,[owner,routine]);
    if (!row) {
      await db.query("COMMIT");
      return [];
    }
    const coalescing=intent.parse(row.spec).latePolicy==="COALESCE";
    // No caller in production opts in until the compatible worker is wired.
    if(coalescing&&options.allowCoalescing!==true){
      await db.query("ROLLBACK");
      return [];
    }
    const {objective,acceptanceCriteria,scope,window,decisions,slot,expiredPrefix}=project(row);
    const covered:Array<{scheduledFor:string;timeIdentity:string}>=[];
    const tasks:string[] = [];
    // The long, strictly expired span has no executable slots. Keep its
    // exact inclusive nominal boundaries and count in the same transaction
    // as the cursor advance. Short windows still use per-slot history.
    if(expiredPrefix) await db.query(`INSERT INTO audit_events
      (user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,'SYSTEM','ROUTINE_EXPIRED_PREFIX','ROUTINE',$2,$3::jsonb,clock_timestamp())`,
    [owner,row.id,JSON.stringify({reason:"SKIPPED_LATE",...expiredPrefix,routineVersionId:row.revision})]);
    for (const {scheduledFor,timeIdentity,disposition} of decisions) {
      const key = row.id+":SCHEDULED:"+timeIdentity;
      const task = disposition==="ELIGIBLE"&&!coalescing ? randomUUID() : null;
      const nominalStatus=task?"QUEUED":disposition==="ELIGIBLE"?"COVERED":disposition;
      const {rows:[occ]} = await db.query<{id:string}>(`
        INSERT INTO occurrences(user_id,routine_id,routine_version_id,schedule_version,
          scheduled_for,time_identity,occurrence_kind,occurrence_key,status)
        SELECT $1,$2,$3,$4,$5,$6,'SCHEDULED',$7,$8 WHERE NOT EXISTS (
          SELECT 1 FROM occurrences WHERE routine_id=$2 AND scheduled_for=$5
            AND (occurrence_kind IS NULL OR occurrence_kind IN ('SCHEDULED','COALESCED')))
        ON CONFLICT (routine_id,time_identity) WHERE occurrence_kind='SCHEDULED'
        DO NOTHING RETURNING id`,[owner,row.id,row.revision,row.schedule_version,
          scheduledFor,timeIdentity,key,nominalStatus]);
      if(occ&&coalescing&&disposition==="ELIGIBLE"){
        const nominal=window.find(item=>item.timeIdentity===timeIdentity);
        if(!nominal)throw Error("COALESCED_NOMINAL_MISSING");
        covered.push(nominal);
      }
      if (!occ || !task) continue;
      await enqueue(db,owner,row,task,occ.id,key,{objective,acceptanceCriteria,scope},
        window.find(item=>item.timeIdentity===timeIdentity));
      tasks.push(task);
    }
    if(coalescing&&covered.length){
      const projection=planCoalescedOccurrence({
        after:new Date(row.due.getTime()-1).toISOString(),
        now:new Date(Math.max(row.observed.getTime(),row.due.getTime())).toISOString(),
        occurrences:covered,
        maxLatenessSeconds:intent.parse(row.spec).maxLatenessSeconds,
        recoveryAuthorized:true,
      }).occurrence;
      if(!projection)throw Error("COALESCED_COVERAGE_MISSING");
      const task=randomUUID(),key=row.id+":COALESCED:"+projection.timeIdentity;
      const {rows:[occ]}=await db.query<{id:string}>(`
        INSERT INTO occurrences(user_id,routine_id,routine_version_id,schedule_version,scheduled_for,
          time_identity,occurrence_kind,occurrence_key,status)
        VALUES($1,$2,$3,$4,$5,$6,'COALESCED',$7,'QUEUED')
        ON CONFLICT(routine_id,occurrence_key) DO NOTHING RETURNING id`,
      [owner,row.id,row.revision,row.schedule_version,projection.scheduledFor,projection.timeIdentity,key]);
      // If an identical consolidated record exists, roll back any new coverage;
      // an unexplained collision must not silently mark slots covered.
      if(!occ)throw Error("COALESCED_DUPLICATE_COVERAGE");
      await enqueue(db,owner,row,task,occ.id,key,{objective,acceptanceCriteria,scope},{
        ...projection,coveredTimeIdentities:covered.map(item=>item.timeIdentity),
      });
      tasks.push(task);
    }
    await db.query(`UPDATE routines SET next_due_at=$1,updated_at=clock_timestamp(),version=version+1
      WHERE id=$2 AND user_id=$3`,[slot?.scheduledFor ?? null,row.id,owner]);
    const valid=await db.query("SELECT id FROM approvals WHERE id=$1 AND expires_at>clock_timestamp()",[row.approval_ref]);
    if(!valid.rows.length) throw Error("ACTIVATION_EXPIRED");
    await db.query("COMMIT");
    return tasks;
  } catch (error) {
    await db.query("ROLLBACK").catch(()=>undefined);
    throw error;
  } finally { db.release(); }
}

function utcWindow(calendar:unknown,after:string,due:Date,now:string,expiredThrough?:string){
  let slot = nextUtcRoutineOccurrence(calendar,after);
  if (slot?.scheduledFor!==due.toISOString()) throw Error("OFF_SCHEDULE_CURSOR");
  if(expiredThrough)slot=nextUtcRoutineOccurrence(calendar,expiredThrough);
  const window = [];
  while (slot && slot.scheduledFor<=now) {
    if (window.length>=MAX_LATE_POLICY_WINDOW_SIZE) throw Error("RECOVERY_WINDOW_TOO_LARGE");
    window.push(slot);
    slot = nextUtcRoutineOccurrence(calendar,slot.scheduledFor);
  }
  return {window,slot};
}

const authorizedRoutine=`
      SELECT r.version,r.id,r.name,v.spec,v.approval_ref,v.id AS revision,r.schedule_version,
             r.next_due_at AS due,statement_timestamp() AS observed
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
      WHERE r.user_id=$1 AND r.id=$2 AND r.next_due_at IS NOT NULL
        AND r.next_due_at=date_trunc('milliseconds',r.next_due_at)
        AND r.project_id IS NULL AND r.budget_microusd=0 AND r.timezone=r.spec->>'timezone'
        AND r.spec->>'kind' IN ('ONCE','INTERVAL','DAILY','WEEKLY','MONTHLY') AND r.spec->'scope'=r.scope
        AND r.spec->>'latePolicy'=r.late_policy
        AND r.spec->>'maxLatenessSeconds'=r.max_lateness_seconds::text
`;

function project(row:Locked){
    const {objective,acceptanceCriteria,scope,latePolicy,maxLatenessSeconds,maxCatchUp,
      enabled:_enabled,budgetMicrousd:budget,operation,...calendar} = intent.parse(row.spec);
    if (latePolicy!=="CATCH_UP_BOUNDED" && maxCatchUp!==undefined) throw Error("UNEXPECTED_CATCH_UP");
    if(latePolicy==="COALESCE"&&(operation!==historyOperation||objective!==historyObjective||
      acceptanceCriteria.length!==1||acceptanceCriteria[0]!==historyCriterion||
      scope.read!==true||Object.keys(scope).length!==1||budget!==0))throw Error("COALESCED_OPERATION_NOT_SUPPORTED");
    const after = new Date(row.due.getTime()-1).toISOString();
    const now = new Date(Math.max(row.observed.getTime(),row.due.getTime())).toISOString();
    const prefix=calendar.kind==="INTERVAL"
      ? projectExpiredUtcPrefix(calendar,row.due.toISOString(),now,maxLatenessSeconds)
      : calendar.kind==="ONCE" ? null
      : projectExpiredCivilPrefix(calendar,row.due.toISOString(),now,maxLatenessSeconds);
    const expiredPrefix=prefix&&prefix.count>=MAX_LATE_POLICY_WINDOW_SIZE?prefix:null;
    const civilNext=(expiredPrefix as {nextScheduledFor?:string|null}|null)?.nextScheduledFor??undefined;
    const {window,slot} = calendar.kind==="ONCE" || calendar.kind==="INTERVAL"
      ? utcWindow(calendar,after,row.due,now,expiredPrefix?.lastScheduledFor)
      : expiredPrefix&&civilNext ? civilWindow(calendar,new Date(civilNext),now,maxLatenessSeconds)
      : expiredPrefix ? {window:[],slot:null}
      : civilWindow(calendar,row.due,now,maxLatenessSeconds);
    const decisions = classifyLateOccurrenceWindow({after,now,occurrences:window,
      policy:latePolicy!=="CATCH_UP_BOUNDED" ? {kind:"SKIP",maxLatenessSeconds}
        : {kind:latePolicy,maxLatenessSeconds,maxCatchUp:maxCatchUp ?? 0}});
    return {objective,acceptanceCriteria,scope,window,decisions,slot,expiredPrefix};
}

// Only changes the admission switch. The approved spec and cursor are immutable here.
export async function setRoutineEnabled(pool:AuthPool,owner:string,id:string,expectedVersion:number,enabled:boolean,options:{localConditions?:true;localCoalescing?:true}={}){
  const db=await pool.connect();
  try {
    await db.query("BEGIN");
    const {rows:[state]}=await db.query<{enabled:boolean;version:number;is_condition:boolean}>(`
      SELECT r.enabled,r.version,r.spec->>'kind'='CONDITION' AS is_condition FROM routines r JOIN users u ON u.id=r.user_id
      WHERE r.user_id=$1 AND r.id=$2 AND u.status='ACTIVE' FOR UPDATE OF r FOR SHARE OF u`,[owner,id]);
    const reject=async()=>{
      await db.query("ROLLBACK");
      return null;
    };
    if(!state || state.version!==expectedVersion) return await reject();
    if(enabled && state.is_condition){
      if(options.localConditions!==true || !await canEnableLocalCondition(db,owner,id)) return await reject();
    }else if(enabled){
      const {rows:[row]}=await db.query<Locked>(authorizedRoutine+" FOR SHARE OF c,v,a",[owner,id]);
      if(!row) return await reject();
      try {
        const spec=intent.parse(row.spec);
        if(spec.latePolicy==="COALESCE" && options.localCoalescing!==true) return await reject();
        project(row);
      } catch { return await reject(); }
      const live=await db.query("SELECT id FROM approvals WHERE id=$1 AND expires_at>clock_timestamp()",[row.approval_ref]);
      if(!live.rows.length) return await reject();
    }
    if(state.enabled!==enabled){
      await db.query(`UPDATE routines SET enabled=$3,version=version+1,updated_at=clock_timestamp()
        WHERE id=$2 AND user_id=$1`,[owner,id,enabled]);
      await db.query(`INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,safe_metadata,occurred_at)
        VALUES($1,'USER',$2,$3,'ROUTINE',$4,$5::jsonb,clock_timestamp())`,
        [owner,owner,enabled?"ROUTINE_ENABLED":"ROUTINE_DISABLED",id,JSON.stringify({version:state.version+1})]);
      state.version++;
    }
    await db.query("COMMIT");
    return {enabled,version:state.version};
  } catch(error) {
    await db.query("ROLLBACK").catch(()=>undefined);
    throw error;
  } finally {db.release();}
}

async function enqueue(db:AuthClient,owner:string,row:Locked,task:string,occurrence:string,key:string,
  {objective,acceptanceCriteria,scope}:Pick<z.infer<typeof intent>,"objective"|"acceptanceCriteria"|"scope">,
  projection:unknown,manual=false){
      await db.query(`INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,authorized_scope,status,eligible_wait_since)
        VALUES($1,$2,'ROUTINE_OCCURRENCE',$3,$4,$5::jsonb,$6::jsonb,'QUEUED',now())`,
        [task,owner,row.name,objective,JSON.stringify(acceptanceCriteria),JSON.stringify(scope)]);
      await db.query("UPDATE occurrences SET task_id=$1 WHERE id=$2 AND user_id=$3",[task,occurrence,owner]);
      await db.query(`INSERT INTO task_events(user_id,task_id,event_seq,event_type,to_status,actor_type,reason_code,evidence_ref)
        VALUES($1,$2,1,'TASK_QUEUED','QUEUED','SYSTEM',$4,$3)`,[owner,task,occurrence,manual?"ROUTINE_MANUAL":"ROUTINE_DUE"]);
      await db.query(`INSERT INTO outbox(user_id,event_type,aggregate_id,event_key,payload)
        VALUES($1,'ROUTINE_OCCURRENCE_QUEUED',$2,$3,$4::jsonb)`,
        [owner,task,key,JSON.stringify({taskId:task,occurrenceId:occurrence,approvalId:row.approval_ref,
          routineVersionId:row.revision,projection})]);
}

// A manual request creates an independent occurrence. The caller never chooses a
// timestamp, permission, cost, task ID or executable operation.
export async function requestManual(pool:AuthPool,owner:string,routine:string,requestId:string,expectedVersion:number){
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const reject=async()=>{await db.query("ROLLBACK");return null;};
    const {rows:[row]}=await db.query<Locked>(authorizedRoutine+
      " AND r.enabled FOR UPDATE OF r FOR SHARE OF u,c,v,a",[owner,routine]);
    if(!row) return await reject();
    const spec=intent.parse(row.spec);
    if(spec.latePolicy==="COALESCE" || spec.operation!==historyOperation || spec.budgetMicrousd!==0 || spec.objective!==historyObjective ||
      spec.scope.read!==true || Object.keys(spec.scope).length!==1 || spec.acceptanceCriteria.length!==1 ||
      spec.acceptanceCriteria[0]!==historyCriterion) return await reject();
    const key=row.id+":MANUAL:"+requestId;
    const {rows:[prior]}=await db.query<{id:string;task_id:string;version:number}>(`
      SELECT o.id,o.task_id,(b.payload->'projection'->>'expectedVersion')::int AS version
      FROM occurrences o JOIN outbox b ON b.user_id=o.user_id AND b.aggregate_id=o.task_id AND b.event_key=o.occurrence_key
      WHERE o.user_id=$1 AND o.routine_id=$2 AND o.occurrence_key=$3 AND o.occurrence_kind='MANUAL'
        AND o.routine_version_id=$4`,[owner,row.id,key,row.revision]);
    if(prior){
      await db.query("ROLLBACK");
      return prior.version===expectedVersion?{occurrenceId:prior.id,taskId:prior.task_id}:null;
    }
    if(row.version!==expectedVersion) return await reject();
    const taskId=randomUUID(),occurrenceId=randomUUID();
    const inserted=await db.query(`INSERT INTO occurrences(id,user_id,routine_id,routine_version_id,schedule_version,
      scheduled_for,time_identity,occurrence_kind,occurrence_key,status)
      VALUES($1,$2,$3,$4,$5,clock_timestamp(),$6,'MANUAL',$7,'QUEUED')
      ON CONFLICT (routine_id,occurrence_key) DO NOTHING RETURNING id`,
      [occurrenceId,owner,row.id,row.revision,row.schedule_version,requestId,key]);
    if(!inserted.rows.length) return await reject();
    await enqueue(db,owner,row,taskId,occurrenceId,key,spec,{expectedVersion,requestId},true);
    const valid=await db.query("SELECT id FROM approvals WHERE id=$1 AND expires_at>clock_timestamp()",[row.approval_ref]);
    if(!valid.rows.length) return await reject();
    await db.query("COMMIT");
    return {occurrenceId,taskId};
  }catch(error){await db.query("ROLLBACK").catch(()=>undefined);throw error;}
  finally{db.release();}
}
