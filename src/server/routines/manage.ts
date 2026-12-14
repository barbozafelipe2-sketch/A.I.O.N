import {historyOperation,historyObjective,historyCriterion} from "./history-contract.js";
import {randomUUID} from "node:crypto";
import {z} from "zod";
import {conditionCriterion,conditionIntent,conditionObjective} from "./claim-local-condition.js";
import type {AuthClient,AuthPool} from "../auth/identity.js";
import {civil,firstCivil} from "./civil-window.js";
import {nextUtcRoutineOccurrence,utcRoutineProjection} from "./schedule-calculator.js";

const version=z.number().int().positive().max(2147483646);
const common={clientRequestId:z.string().uuid()};
const draft={
  ...common,name:z.string().trim().min(1).max(120),confirmScope:z.literal(true),
  spec:z.object({
    operation:z.literal(historyOperation).optional(),
    schedule:z.union([utcRoutineProjection,civil]),
    objective:z.string().trim().min(1).max(1000),
    acceptanceCriteria:z.array(z.string().trim().min(1).max(300)).min(1).max(10),
    scope:z.object({read:z.literal(true)}).strict(),
    maxLatenessSeconds:z.number().int().min(0).max(2147483647),
    latePolicy:z.enum(["SKIP","CATCH_UP_BOUNDED"]),maxCatchUp:z.number().int().min(1).max(256).optional()
  }).strict().refine(s=>(s.latePolicy==="SKIP")===(s.maxCatchUp===undefined))
    .refine(s=>!s.operation || (s.objective===historyObjective && s.acceptanceCriteria.length===1 && s.acceptanceCriteria[0]===historyCriterion)),
};
export const commands={
  create:z.object(draft).strict(),
  edit:z.object({...draft,expectedVersion:version}).strict(),
  approve:z.object({...common,expectedVersion:version,revisionId:z.string().uuid(),
    specHash:z.string().regex(/^[a-f0-9]{64}$/),confirmScope:z.literal(true),
    expiresAt:z.string().datetime({precision:3})}).strict(),
};
type Action=keyof typeof commands;
const coalescingDetails=z.object({
  operation:z.literal(historyOperation),
  objective:z.literal(historyObjective),
  acceptanceCriteria:z.tuple([z.literal(historyCriterion)]),
  scope:z.object({read:z.literal(true)}).strict(),
  maxLatenessSeconds:z.number().int().min(0).max(2147483647),
  latePolicy:z.literal("COALESCE"),
}).strict();
const coalescingDraft={
  ...common,name:draft.name,confirmScope:z.literal(true),
  spec:coalescingDetails.extend({schedule:z.union([utcRoutineProjection,civil])}).strict(),
};
const coalescingCommands={create:z.object(coalescingDraft).strict(),
  edit:z.object({...coalescingDraft,expectedVersion:version}).strict()};

function validStoredCoalescing(value:unknown){
  if(typeof value!=="object" || value===null || Array.isArray(value)) return false;
  const {enabled,budgetMicrousd,operation,objective,acceptanceCriteria,scope,maxLatenessSeconds,latePolicy,...schedule}
    =value as Record<string,unknown>;
  return enabled===true && budgetMicrousd===0 && coalescingDraft.spec.safeParse({
    operation,objective,acceptanceCriteria,scope,maxLatenessSeconds,latePolicy,schedule,
  }).success;
}

const conditionDraft={
  ...common,name:draft.name,confirmScope:z.literal(true),
  spec:z.object({kind:z.literal("CONDITION"),sourceRoutineId:z.string().uuid().toLowerCase(),
    threshold:z.number().int().min(1).max(100_000)}).strict(),
};
const conditionCommands={create:z.object(conditionDraft).strict(),
  edit:z.object({...conditionDraft,expectedVersion:version}).strict()};

async function lockConditionSource(db:AuthClient,owner:string,routine:string,source:string){
  if(routine===source) return false;
  const {rows}=await db.query(`SELECT s.id FROM routines s
    WHERE s.user_id=$1 AND s.id=$2 AND s.project_id IS NULL AND s.budget_microusd=0
      AND s.spec->>'operation'=$3 AND s.spec->>'objective'=$4
      AND s.spec->'acceptanceCriteria'=$5::jsonb AND s.spec->'scope'=s.scope
      AND s.scope='{"read":true}'::jsonb AND s.spec->>'kind' IN ('ONCE','INTERVAL','DAILY','WEEKLY','MONTHLY')
    FOR SHARE`,[owner,source,historyOperation,historyObjective,JSON.stringify([historyCriterion])]);
  return rows.length===1;
}
type Receipt={id:string;version:number;revisionId:string;specHash:string};
export class RoutineInputError extends Error {}

export async function manageRoutine(pool:AuthPool,owner:string,id:string|null,action:Action,input:unknown,options:{localConditions?:true;localCoalescing?:true}={}){
  const standard=commands[action].safeParse(input);
  const localCondition=action!=="approve" && options.localConditions===true
    ? conditionCommands[action].safeParse(input) : null;
  const localCoalescing=action!=="approve" && options.localCoalescing===true
    ? coalescingCommands[action].safeParse(input) : null;
  const parsed=standard.success?standard:localCondition?.success?localCondition:localCoalescing??standard;
  if(!parsed.success || (action==="create")!==(id===null)) throw new RoutineInputError();
  const data=parsed.data;
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const conflict=async()=>{await db.query("ROLLBACK");return null;};
    const {rows:[account]}=await db.query<{now:Date}>(
      "SELECT clock_timestamp() AS now FROM users WHERE id=$1 AND status='ACTIVE' FOR SHARE",[owner]);
    if(!account) return await conflict();
    const route="routine/"+action+"/"+(id??"");
    const args=[owner,route,data.clientRequestId,JSON.stringify(data)];
    const inserted=await db.query(`INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,status)
      VALUES($1,$2,$3,encode(sha256(convert_to($4::jsonb::text,'UTF8')),'hex'),'PENDING')
      ON CONFLICT DO NOTHING RETURNING request_id`,args);
    if(!inserted.rows.length){
      const {rows:[prior]}=await db.query<{receipt:Receipt}>(`SELECT response_ref::jsonb AS receipt FROM api_idempotency
        WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND status='COMPLETED'
        AND payload_hash=encode(sha256(convert_to($4::jsonb::text,'UTF8')),'hex')`,args);
      await db.query("ROLLBACK");
      return prior?.receipt??null;
    }
    const routine=id??randomUUID();
    let receipt:Receipt;
    if("revisionId" in data){
      const {rows:[current]}=await db.query<{id:string;spec:unknown;is_condition:boolean}>(`SELECT v.id,v.spec,v.spec->>'kind'='CONDITION' AS is_condition FROM routines r
        JOIN routine_versions v ON v.routine_id=r.id AND v.user_id=r.user_id AND v.version_no=r.schedule_version
        WHERE r.user_id=$1 AND r.id=$2 AND r.version=$3 AND v.id=$4 AND v.spec_hash=$5
        AND v.spec_hash=encode(sha256(convert_to(v.spec::text,'UTF8')),'hex')
        AND r.spec=v.spec AND v.scope_snapshot=r.scope AND r.scope='{"read":true}'::jsonb
        AND r.project_id IS NULL AND r.budget_microusd=0 AND NOT r.enabled
        AND ((r.spec->>'kind' IS DISTINCT FROM 'CONDITION' AND r.next_due_at IS NOT NULL)
          OR ($7 AND r.spec->>'kind'='CONDITION' AND r.next_due_at IS NULL))
        AND ($8 OR r.spec->>'latePolicy' IS DISTINCT FROM 'COALESCE')
        AND v.approval_ref IS NULL AND $6::timestamptz>clock_timestamp()
        FOR UPDATE OF r,v`,[owner,routine,data.expectedVersion,data.revisionId,data.specHash,data.expiresAt,options.localConditions===true,options.localCoalescing===true]);
      if(!current) return await conflict();
      if(current.spec && typeof current.spec==="object" && "latePolicy" in current.spec
        && current.spec.latePolicy==="COALESCE" && !validStoredCoalescing(current.spec)) return await conflict();
      if(current.is_condition){
        const spec=conditionIntent.safeParse(current.spec);
        if(!spec.success || !await lockConditionSource(db,owner,routine,spec.data.condition.routineId))
          return await conflict();
      }
      const task=randomUUID(),approval=randomUUID();
      await db.query(`INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,status)
        VALUES($1,$2,'ROUTINE_APPROVAL','Routine approval','Record owner consent','["Confirmed"]','COMPLETED')`,[task,owner]);
      await db.query(`INSERT INTO approvals(id,user_id,task_id,action,resource,params_hash,max_cost_microusd,
        consumed_cost_microusd,nonce_hash,status,expires_at,approved_at,decided_by)
        VALUES($1,$2,$3,'ROUTINE_ACTIVATE',$4,$5,0,0,encode(sha256(convert_to($6,'UTF8')),'hex'),
          'APPROVED',$7,clock_timestamp(),$8)`,[approval,owner,task,current.id,data.specHash,randomUUID(),data.expiresAt,owner]);
      await db.query("UPDATE routine_versions SET approval_ref=$1 WHERE id=$2",[approval,current.id]);
      await db.query("UPDATE routines SET version=version+1,updated_at=clock_timestamp() WHERE id=$1",[routine]);
      receipt={id:routine,version:data.expectedVersion+1,revisionId:current.id,specHash:data.specHash};
    }else{
      let values:unknown[];
      const local="sourceRoutineId" in data.spec;
      if("sourceRoutineId" in data.spec){
        if(!await lockConditionSource(db,owner,routine,data.spec.sourceRoutineId)) return await conflict();
        const spec=conditionIntent.parse({kind:"CONDITION",enabled:true,budgetMicrousd:0,
          scope:{read:true},objective:conditionObjective,acceptanceCriteria:[conditionCriterion],
          condition:{source:"VERIFIED_SCHEDULED_COMPLETION_COUNT",routineId:data.spec.sourceRoutineId,
            operator:"GTE",threshold:data.spec.threshold}});
        values=[routine,owner,data.name,spec,"UTC",null,"SKIP",0,spec.scope];
      }else{
        const {schedule,...details}=data.spec;
        let first;
        try{
          first=schedule.kind==="ONCE" || schedule.kind==="INTERVAL"
            ? nextUtcRoutineOccurrence(schedule,new Date(account.now.getTime()-1).toISOString())
            : firstCivil(schedule,account.now);
        }catch{throw new RoutineInputError();}
        if(!first) throw new RoutineInputError();
        const spec={...schedule,...details,enabled:true,budgetMicrousd:0};
        values=[routine,owner,data.name,spec,schedule.timezone,first.scheduledFor,
          details.latePolicy,details.maxLatenessSeconds,details.scope];
      }
      const saved="expectedVersion" in data
        ? await db.query(`UPDATE routines SET name=$3,spec=$4,timezone=$5,next_due_at=$6,late_policy=$7,
          max_lateness_seconds=$8,scope=$9,enabled=false,schedule_version=schedule_version+1,
          version=version+1,updated_at=clock_timestamp() WHERE id=$1 AND user_id=$2 AND version=$10
          AND project_id IS NULL AND budget_microusd=0
          AND (routines.spec->>'kind' IS NOT DISTINCT FROM 'CONDITION')=$11
          AND ($12 OR routines.spec->>'latePolicy' IS DISTINCT FROM 'COALESCE')
          RETURNING id`,[...values,data.expectedVersion,local,options.localCoalescing===true])
        : await db.query(`INSERT INTO routines(id,user_id,name,spec,timezone,next_due_at,late_policy,
          max_lateness_seconds,scope,budget_microusd,enabled) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,0,false) RETURNING id`,values);
      if(!saved.rows.length) return await conflict();
      const {rows:[rev]}=await db.query<{id:string;spec_hash:string}>(`INSERT INTO routine_versions
        (user_id,routine_id,version_no,spec_hash,spec,scope_snapshot)
        SELECT user_id,id,schedule_version,encode(sha256(convert_to(spec::text,'UTF8')),'hex'),spec,scope
        FROM routines WHERE id=$1 RETURNING id,spec_hash`,[routine]);
      if(!rev) throw Error("REVISION_MISSING");
      receipt={id:routine,revisionId:rev.id,specHash:rev.spec_hash,version:"expectedVersion" in data?version.parse(data.expectedVersion)+1:1};
    }
    await db.query(`INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,'USER',$2,$3,'ROUTINE',$4,$5,clock_timestamp())`,[owner,owner,"ROUTINE_"+action.toUpperCase(),routine,receipt]);
    await db.query(`UPDATE api_idempotency SET status='COMPLETED',response_ref=$4
      WHERE user_id=$1 AND route_key=$2 AND request_id=$3`,[owner,route,data.clientRequestId,JSON.stringify(receipt)]);
    await db.query("COMMIT");
    return receipt;
  }catch(error){
    await db.query("ROLLBACK").catch(()=>undefined);
    throw error;
  }finally{db.release();}
}

// Stop future admissions and invalidate outstanding activation grants, including
// older revisions whose tasks may already be queued. Never erase audit evidence.
export async function revokeRoutine(pool:AuthPool,owner:string,id:string,expectedVersion:number){
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const {rows:[row]}=await db.query<{version:number}>(`SELECT r.version FROM routines r
      JOIN users u ON u.id=r.user_id WHERE r.user_id=$1 AND r.id=$2 AND r.version=$3
      AND u.status='ACTIVE' AND r.project_id IS NULL AND r.budget_microusd=0
      FOR UPDATE OF r FOR SHARE OF u`,[owner,id,expectedVersion]);
    if(!row){await db.query("ROLLBACK");return null;}
    const changed=await db.query(`UPDATE approvals a SET status='REVOKED',version=a.version+1
      FROM routine_versions v WHERE v.user_id=$1 AND v.routine_id=$2 AND a.user_id=v.user_id
      AND a.id=v.approval_ref AND a.action='ROUTINE_ACTIVATE' AND a.resource=v.id::text
      AND a.status='APPROVED' RETURNING a.id`,[owner,id]);
    if(!changed.rows.length){await db.query("ROLLBACK");return null;}
    await db.query("UPDATE routines SET enabled=false,version=version+1,updated_at=clock_timestamp() WHERE id=$1",[id]);
    await db.query(`INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,'USER',$2,'ROUTINE_GRANTS_REVOKED','ROUTINE',$3,$4,clock_timestamp())`,
      [owner,owner,id,{revoked:changed.rows.length,version:row.version+1}]);
    await db.query("COMMIT");
    return {enabled:false,version:row.version+1};
  }catch(error){await db.query("ROLLBACK").catch(()=>undefined);throw error;}
  finally{db.release();}
}
