import {z} from "zod";
import {randomUUID} from "node:crypto";
import type {AuthPool, AuthClient} from "../auth/identity.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";
import {historyOperation,historyObjective,historyCriterion} from "./history-contract.js";

import {conditionCriterion,conditionIntent,conditionObjective} from "./claim-local-condition.js";

type Item={owner:string;task:string;occ:string;routine:string;event:string;status:string;fence:number;
  approval:string;revision:string;epoch:number;authorized:boolean;spec:unknown;projection:unknown;projection_hash:string|null;scheduled_for:Date;time_identity:string};
export type Claim={task:string;fence:number;token:string};

// One durable transition per transaction. A claim stores its immutable input
// checkpoint before yielding. Only a live fence may commit a local result.
async function advance(pool:AuthPool,sub:string,claim?:Claim,condition=false,coalesced=false,selectedTaskId?:string){
  if(!sub.trim()) throw Error("OWNER_REQUIRED");
  const db=await pool.connect();
  const stepKey=condition?"CONDITION":"COUNT";
  const strategy=condition?"LOCAL_CONDITION":"LOCAL_COUNT";
  const completedReason=condition?"CONDITION_VERIFIED":"COUNT_VERIFIED";
  try{
    await db.query("BEGIN");
    const {rows:[item]}=await db.query<Item>(`
      SELECT t.user_id AS owner,t.id AS task,o.id AS occ,o.routine_id AS routine,
        b.id AS event,t.status,t.fence,a.id AS approval,v.id AS revision,c.control_epoch AS epoch,v.spec,o.scheduled_for,o.time_identity,b.payload->'projection' AS projection,
        encode(sha256(convert_to((b.payload->'projection')::text,'UTF8')),'hex') AS projection_hash,
        (r.enabled AND r.schedule_version=o.schedule_version AND a.status='APPROVED' AND a.approved_at<=clock_timestamp() AND a.expires_at>clock_timestamp()
          AND a.consumed_at IS NULL AND a.consumed_dispatches<a.max_dispatches
          AND a.max_cost_microusd=0 AND a.consumed_cost_microusd=0) AS authorized
      FROM tasks t JOIN users u ON u.id=t.user_id
      JOIN system_controls c ON c.user_id=u.id AND c.dispatch_enabled
      JOIN occurrences o ON o.task_id=t.id AND o.user_id=u.id AND ${condition ? "o.occurrence_kind='CONDITION'" : coalesced ? "o.occurrence_kind='COALESCED'" : "o.occurrence_kind IN ('SCHEDULED','MANUAL')"}
      JOIN routines r ON r.id=o.routine_id AND r.user_id=u.id
 
      JOIN routine_versions v ON v.id=o.routine_version_id AND v.user_id=u.id AND v.routine_id=o.routine_id
        AND v.version_no=o.schedule_version AND v.spec_hash=encode(sha256(convert_to(v.spec::text,'UTF8')),'hex')
      JOIN approvals a ON a.id=v.approval_ref AND a.user_id=u.id AND a.resource=v.id::text
        AND a.action='ROUTINE_ACTIVATE' AND a.params_hash=v.spec_hash
      JOIN outbox b ON b.aggregate_id=t.id AND b.user_id=u.id AND b.event_key=o.occurrence_key
        AND b.event_type='ROUTINE_OCCURRENCE_QUEUED' AND b.published_at IS NULL
        AND b.payload->>'approvalId'=a.id::text AND b.payload->>'occurrenceId'=o.id::text
        AND b.payload->>'routineVersionId'=v.id::text AND b.payload->>'taskId'=t.id::text
      WHERE u.google_issuer=$1 AND u.google_sub=$2 AND u.status='ACTIVE'
        AND t.kind='ROUTINE_OCCURRENCE' AND t.project_id IS NULL AND t.result_ref IS NULL
        AND t.pause_requested_at IS NULL AND t.cancel_requested_at IS NULL
        AND t.available_at<=now() AND b.available_at<=now() AND o.scheduled_for<=now()
        AND t.status=o.status
        AND (r.enabled OR r.schedule_version<>o.schedule_version OR a.status<>'APPROVED' OR a.expires_at<=clock_timestamp())
        AND ${condition ? `v.spec->>'kind'=$3
          AND o.time_identity=v.id::text||':1' AND o.occurrence_key=o.routine_id::text||':CONDITION:'||o.time_identity
          AND b.payload->'projection'='{"transition":1}'::jsonb` : "v.spec->>'operation'=$3"}
        AND ${coalesced ? "v.spec->>'latePolicy'='COALESCE'" : "TRUE"}
        AND v.spec->>'objective'=$4 AND t.objective=$4
        AND t.acceptance=$5::jsonb AND v.spec->'acceptanceCriteria'=t.acceptance
        AND v.spec->'scope'=v.scope_snapshot AND v.scope_snapshot=t.authorized_scope
        AND t.authorized_scope='{"read":true}'::jsonb AND v.spec->>'budgetMicrousd'='0'
        AND (${claim ? "t.id=$6 AND t.status='RUNNING' AND t.fence=$7 AND t.lease_owner=$8 AND t.lease_until>clock_timestamp()"
          : "t.status='QUEUED' OR (t.status='RUNNING' AND t.lease_until<=clock_timestamp() AND t.lease_owner LIKE 'vigia:%')"})
        ${!claim&&selectedTaskId!==undefined?"AND t.id=$6":""}
      ORDER BY t.priority,t.available_at,t.id LIMIT 1
      FOR UPDATE OF t,o,b SKIP LOCKED FOR SHARE OF u,c,v,a,r SKIP LOCKED`,
      [GOOGLE_ISSUER,sub,condition?"CONDITION":historyOperation,condition?conditionObjective:historyObjective,
        JSON.stringify([condition?conditionCriterion:historyCriterion]),
        ...(claim?[claim.task,claim.fence,claim.token]:selectedTaskId===undefined?[]:[selectedTaskId])]);
    if(!item){await db.query("ROLLBACK");return null;}
    const {owner,task,occ,event,status}=item;
    const fence=claim?item.fence:item.fence+1;
    const token=claim?.token??"vigia:"+randomUUID();
    let next="BLOCKED",reason="APPROVAL_INVALID",result:string|null=null;
    let conditionProven=!condition;
    if(condition && item.authorized){
      const intent=conditionIntent.safeParse(item.spec);
      if(intent.success && intent.data.condition.routineId!==item.routine){
        const {rows:[valid]}=await db.query(`SELECT r.id FROM routines r
          JOIN routine_condition_states s ON s.user_id=r.user_id AND s.routine_id=r.id
            AND s.routine_version_id=$3
          JOIN routine_versions v ON v.id=s.routine_version_id AND v.user_id=r.user_id AND v.routine_id=r.id
          WHERE r.user_id=$1 AND r.id=$2 AND r.enabled AND r.project_id IS NULL
            AND r.budget_microusd=0 AND r.next_due_at IS NULL AND r.schedule_version=v.version_no
            AND r.spec=v.spec AND r.scope=v.scope_snapshot
            AND s.matched AND s.transition_seq=1 AND s.sample_count >= $4
          FOR SHARE OF r,s`,[owner,item.routine,item.revision,intent.data.condition.threshold]);
        conditionProven=Boolean(valid);
      }
      if(!conditionProven) reason="CONDITION_EVIDENCE_INVALID";
    }
    const coverageProven=!coalesced || (item.authorized && await exactCoalescedCoverage(db,item));
    if(coalesced && item.authorized && !coverageProven)reason="COALESCED_COVERAGE_INVALID";
    const checkpointRef=[occ,item.revision,item.approval,item.epoch,
      ...(coalesced?[item.projection_hash]:[])].join(":");
    if(item.authorized && conditionProven && coverageProven && !claim){
      const {rows:[plan]}=await db.query<{id:string}>(`INSERT INTO plan_versions(user_id,task_id,version_no,
        objective,expected_result,criteria,dependencies,constraints,hypotheses,strategy,alternatives,
        estimated_cost_microusd,review_condition,reason)
        SELECT user_id,id,1,objective,$2,acceptance,'[]',authorized_scope,'[]',$3,'[]',
          0,'AUTHORIZATION_CHANGE','ROUTINE' FROM tasks WHERE id=$1
        ON CONFLICT(task_id,version_no) DO NOTHING RETURNING id`,[task,condition?"threshold transition":"integer",strategy]);
      if(!plan && status==="QUEUED") throw Error("UNEXPECTED_PLAN");
      const {rows:[step]}=await db.query<{id:string;plan_version_id:string}>(`INSERT INTO steps
        (user_id,task_id,plan_version_id,step_key,kind,status,input_ref,fence,attempt_count)
        SELECT user_id,task_id,id,$4,'READ','RUNNING',$2,$3,1 FROM plan_versions WHERE task_id=$1 AND version_no=1
        ON CONFLICT(task_id,step_key) DO UPDATE SET fence=excluded.fence,attempt_count=steps.attempt_count+1,
          version=steps.version+1,updated_at=now() WHERE steps.status='RUNNING' AND steps.input_ref=excluded.input_ref
        RETURNING id,plan_version_id`,[task,occ,fence,stepKey]);
      if(!step) throw Error("CHECKPOINT_MISSING");
      const ref=checkpointRef;
      await db.query(`INSERT INTO checkpoints(user_id,task_id,step_id,plan_version_id,fence,checkpoint_no,manifest_ref)
        VALUES($1,$2,$3,$4,$5,$5,$6)`,[owner,task,step.id,step.plan_version_id,fence,ref]);
      await db.query("UPDATE steps SET checkpoint_ref=$2 WHERE id=$1",[step.id,ref]);
      next="RUNNING";reason=status==="RUNNING"?"LEASE_RECOVERED":"INPUT_CHECKPOINT";
    }else if(item.authorized && conditionProven && coverageProven && claim){
      const {rows:[verified]}=await db.query(`SELECT s.id FROM steps s JOIN checkpoints p ON p.step_id=s.id
        AND p.plan_version_id=s.plan_version_id AND p.task_id=s.task_id AND p.user_id=s.user_id
        WHERE s.task_id=$1 AND s.step_key=$4 AND p.fence=$2 AND s.fence=p.fence AND p.manifest_ref=$3
        AND s.checkpoint_ref=p.manifest_ref AND s.status='RUNNING' FOR UPDATE OF s`,
        [task,fence,checkpointRef,stepKey]);
      if(!verified) throw Error("CHECKPOINT_CHANGED");
      const {rows:[proof]}=condition
        ? await db.query<{id:string}>(`INSERT INTO audit_events
          (user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
          VALUES($1,'SYSTEM','ROUTINE_CONDITION_RESULT','TASK',$2,
            jsonb_build_object('transition',1),clock_timestamp()) RETURNING id`,[owner,task])
        : await db.query<{id:string}>(`INSERT INTO audit_events
        (user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
        SELECT $1,'SYSTEM','ROUTINE_COUNT_RESULT','TASK',$2,jsonb_build_object('count',count(*)::text),clock_timestamp()
        FROM occurrences WHERE user_id=$1 AND routine_id=$3 AND occurrence_kind='SCHEDULED'
          AND scheduled_for<(SELECT scheduled_for FROM occurrences WHERE id=$4) RETURNING id`,
        [owner,task,item.routine,occ]);
      if(!proof) throw Error("MISSING_PROOF");
      result=proof.id;next="COMPLETED";reason=completedReason;
    }
    if(next!=="RUNNING"){
      await db.query("UPDATE steps SET status=$2,output_ref=$3,version=version+1,updated_at=now() WHERE task_id=$1 AND step_key=$4",[task,next,result,stepKey]);
      await db.query("UPDATE outbox SET published_at=clock_timestamp(),delivery_count=delivery_count+1 WHERE id=$1",[event]);
    }
    const saved=await db.query(`UPDATE tasks SET status=$2,fence=$3,lease_owner=$4,last_served_at=clock_timestamp(),
      lease_until=CASE WHEN $2='RUNNING' THEN clock_timestamp()+interval '60 seconds' END,
      reason_code=$5,result_ref=$6,updated_at=clock_timestamp(),version=version+1,
      active_plan_version=CASE WHEN $2='RUNNING' THEN 1 ELSE active_plan_version END
      WHERE id=$1 AND ($2<>'COMPLETED' OR (lease_until>clock_timestamp() AND
        EXISTS(SELECT 1 FROM approvals WHERE id=$7 AND expires_at>clock_timestamp()))) RETURNING id`,
      [task,next,fence,next==="RUNNING"?token:null,reason,result,item.approval]);
    if(!saved.rows.length) throw Error("CLAIM_EXPIRED");
    await db.query("UPDATE occurrences SET status=$2 WHERE id=$1",[occ,next]);
    await db.query(`INSERT INTO task_events(user_id,task_id,event_seq,event_type,from_status,to_status,actor_type,reason_code,evidence_ref)
      SELECT $1,$2,coalesce(max(event_seq),0)+1,'VIGIA_TRANSITION',$3,$4,'SYSTEM',$5,$6
      FROM task_events WHERE task_id=$2`,[owner,task,status,next,reason,result??occ]);
    await db.query("COMMIT");
    return {task,token,fence,next};
  }catch(error){await db.query("ROLLBACK").catch(()=>undefined);throw error;}
  finally{db.release();}
}

function isUtc(value:string){
  const epoch=Date.parse(value);
  return Number.isFinite(epoch)&&new Date(epoch).toISOString()===value;
}
const coalescedEvidence=z.object({
  kind:z.literal("COALESCED"),scheduledFor:z.string().refine(isUtc),timeIdentity:z.string(),
  coveredWindow:z.object({
    firstScheduledFor:z.string().refine(isUtc),lastScheduledFor:z.string().refine(isUtc),
    count:z.number().int().min(1).max(256),
  }).strict(),
  coveredTimeIdentities:z.array(z.string().min(1).max(160)).min(1).max(256),
}).strict();

async function exactCoalescedCoverage(db:AuthClient,item:Item){
  const parsed=coalescedEvidence.safeParse(item.projection);
  if(!parsed.success || !item.projection_hash)return false;
  const {coveredWindow,coveredTimeIdentities,scheduledFor,timeIdentity}=parsed.data;
  const {firstScheduledFor:first,lastScheduledFor:last,count}=coveredWindow;
  if(first>last || scheduledFor!==last || scheduledFor!==item.scheduled_for.toISOString()
    || timeIdentity!==item.time_identity || timeIdentity!==`window:${first}:${last}`
    || count!==coveredTimeIdentities.length || new Set(coveredTimeIdentities).size!==count)return false;
  const {rows}=await db.query<{time_identity:string;scheduled_for:Date}>(`
    SELECT time_identity,scheduled_for FROM occurrences
    WHERE user_id=$1 AND routine_id=$2 AND routine_version_id=$3 AND time_identity=ANY($4::text[])
      AND occurrence_kind='SCHEDULED' AND status='COVERED' AND task_id IS NULL
    ORDER BY scheduled_for,id FOR SHARE`,[item.owner,item.routine,item.revision,coveredTimeIdentities]);
  return rows.length===count&&rows[0]?.scheduled_for.toISOString()===first
    && rows.at(-1)?.scheduled_for.toISOString()===last
    && rows.every((slot,i)=>slot.time_identity===coveredTimeIdentities[i]);
}

// Only explicit internal callers may run grouped work. The hosted worker
// continues to select ordinary history tasks until a separate rollout.
export const claimCoalescedHistory=(pool:AuthPool,sub:string)=>advance(pool,sub,undefined,false,true);
export const finishCoalescedHistory=(pool:AuthPool,sub:string,claim:Claim)=>advance(pool,sub,claim,false,true);

export const claimHistory=(pool:AuthPool,sub:string,selectedTaskId?:string)=>advance(pool,sub,undefined,false,false,selectedTaskId);
export const finishHistory=(pool:AuthPool,sub:string,claim:Claim)=>advance(pool,sub,claim);
// Deliberately excluded from runVigia and any hosted entry point until the
// native admission and worker are jointly authorized for that environment.
export const claimConditionResult=(pool:AuthPool,sub:string)=>advance(pool,sub,undefined,true);
export const finishConditionResult=(pool:AuthPool,sub:string,claim:Claim)=>advance(pool,sub,claim,true);
export async function runVigia(pool:AuthPool,sub:string,canStart:()=>boolean=()=>true){
  for(let n=0;n<4&&canStart();n++){
    const claim=await claimHistory(pool,sub);
    if(!claim) break;
    if(claim.next==="RUNNING") await finishHistory(pool,sub,claim);
  }
}

export async function readHistoryResults(pool:AuthPool,owner:string,routine:string){
  const {rows}=await pool.query(`SELECT o.id AS "occurrenceId",o.scheduled_for AS "scheduledFor",
    o.schedule_version AS "scheduleVersion",e.occurred_at AS "completedAt",e.safe_metadata->>'count' AS count
    FROM occurrences o JOIN tasks t ON t.user_id=o.user_id AND t.id=o.task_id
    JOIN audit_events e ON e.user_id=t.user_id AND e.resource_id=t.id::text AND e.id::text=t.result_ref
    WHERE o.user_id=$1 AND o.routine_id=$2 AND t.kind='ROUTINE_OCCURRENCE'
      AND o.status='COMPLETED' AND t.status='COMPLETED' AND e.event_type='ROUTINE_COUNT_RESULT'
    ORDER BY o.scheduled_for DESC,o.id LIMIT 50`,[owner,routine]);
  return rows;
}
