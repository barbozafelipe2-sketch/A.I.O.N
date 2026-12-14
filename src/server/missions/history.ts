import {randomUUID} from "node:crypto";
import {z} from "zod";
import type {AuthPool,AuthClient} from "../auth/identity.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";
import {selectLocalMissionSteps} from "./plan-graph.js";

import {objectives,criteriaFor,type Objective} from "./planner.js";
const scope=z.object({routineId:z.string().uuid().toLowerCase(),read:z.literal(true)}).strict();
const request=z.object({clientRequestId:z.string().uuid(),objective:z.enum(objectives),
  authorizedScope:scope,requestedBudgetMicrousd:z.literal(0).optional()}).strict();
const graph=(version:number,groupsFirst=false)=>{
  const inputs=version===1?(groupsFirst?["groups","total"]:["total","groups"]):["snapshot"];
  const key=(k:string)=>"v"+version+"_"+k;
  return {schemaVersion:1,steps:[...inputs.map(k=>({key:key(k),kind:"DETERMINISTIC",dependsOn:[] as string[]})),
    {key:key("verify"),kind:"VERIFY",dependsOn:inputs.map(key)}]};
};
async function tx<T>(pool:AuthPool,work:(db:AuthClient)=>Promise<T>){
  const db=await pool.connect();
  try{await db.query("BEGIN");const result=await work(db);await db.query("COMMIT");return result;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}
  finally{db.release();}
}
async function plan(db:AuthClient,user:string,task:string,n:number,previous:string|null,groupsFirst=false){
  const g=graph(n,groupsFirst);
  if(selectLocalMissionSteps(g,[]).kind!=="READY") throw Error("INVALID_GRAPH");
  const id=randomUUID();
  await db.query(`INSERT INTO plan_versions(id,user_id,task_id,version_no,previous_version_id,objective,
    expected_result,criteria,dependencies,constraints,hypotheses,strategy,alternatives,planned_steps,
    schema_version,estimated_cost_microusd,review_condition,reason)
    SELECT $1,user_id,id,$2,$3,objective,'Verified status totals',acceptance,$4,authorized_scope,'[]',
      $5,'[]',$6,1,0,'COUNTS_CHANGED',$7 FROM tasks WHERE user_id=$8 AND id=$9`,
    [id,n,previous,JSON.stringify(g.steps.map(s=>s.dependsOn)),n===1?(groupsFirst?"GROUPS_FIRST":"SEPARATE_COUNTS"):"SINGLE_SNAPSHOT",
      JSON.stringify(g.steps),previous?"COUNTS_CHANGED":"OWNER_REQUEST",user,task]);
  const ids=new Map<string,string>();
  for(const s of g.steps){
    const step=randomUUID();
    ids.set(s.key,step);
    await db.query(`INSERT INTO steps(id,user_id,task_id,plan_version_id,step_key,kind,status)
      VALUES($1,$2,$3,$4,$5,$6,'PENDING')`,[step,user,task,id,s.key,s.kind]);
    for(const dep of s.dependsOn) await db.query("INSERT INTO step_dependencies(user_id,task_id,step_id,depends_on_step_id) VALUES($1,$2,$3,$4)",[user,task,step,ids.get(dep)]);
  }
}
async function event(db:AuthClient,user:string,task:string,from:string|null,to:string,reason:string,ref:string|null){
  await db.query(`INSERT INTO task_events(user_id,task_id,event_seq,event_type,from_status,to_status,actor_type,reason_code,evidence_ref)
    SELECT $1,$2,coalesce(max(event_seq),0)+1,'MISSION_TRANSITION',$3,$4,'SYSTEM',$5,$6
    FROM task_events WHERE task_id=$2`,[user,task,from,to,reason,ref]);
}
export class InvalidMission extends Error{}
export async function createHistoryMission(pool:AuthPool,user:string,raw:unknown,order:"TOTAL_FIRST"|"GROUPS_FIRST"="TOTAL_FIRST"){
  const parsed=request.safeParse(raw);
  if(!parsed.success) throw new InvalidMission();
  const data=parsed.data;
  return tx(pool,async db=>{
    const allowed=await db.query(`SELECT r.id FROM routines r JOIN users u ON r.user_id=u.id
      WHERE u.id=$1 AND u.status='ACTIVE' AND r.id=$2 AND r.project_id IS NULL AND r.budget_microusd=0 FOR SHARE`,
      [user,data.authorizedScope.routineId]);
    if(!allowed.rows.length) return null;
    const task=randomUUID(),args=[user,data.clientRequestId,JSON.stringify(data)];
    const inserted=await db.query(`INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,response_ref,status)
      VALUES($1,'MISSION_HISTORY_V1',$2,encode(sha256(convert_to($3,'UTF8')),'hex'),$4,'COMPLETED')
      ON CONFLICT DO NOTHING RETURNING request_id`,[...args,task]);
    if(!inserted.rows.length){
      const {rows:[old]}=await db.query<{response_ref:string}>(`SELECT response_ref FROM api_idempotency WHERE user_id=$1
        AND route_key='MISSION_HISTORY_V1' AND request_id=$2 AND payload_hash=encode(sha256(convert_to($3,'UTF8')),'hex')`,args);
      return old?.response_ref??null;
    }
    await db.query(`INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,authorized_scope,status,active_plan_version,eligible_wait_since)
      VALUES($1,$2,'MISSION',$3,$3,$4,$5,'QUEUED',1,now())`,[task,user,data.objective,JSON.stringify(criteriaFor(data.objective)),data.authorizedScope]);
    await plan(db,user,task,1,null,order==="GROUPS_FIRST");
    await event(db,user,task,null,"QUEUED","OWNER_REQUEST",null);
    return task;
  });
}

type Job={objective:Objective;strategy:string;user_id:string;id:string;status:string;plan:string;n:number;routine:string;fence:number};
type Step={deps:string[];id:string;step_key:string;status:string;output:Record<string,unknown>|null};
const snapshot=(goal:Objective)=>{
  const column=goal===objectives[0]?"status":"coalesce(occurrence_kind,'LEGACY')";
  return `SELECT (SELECT count(*)::text FROM occurrences WHERE user_id=$1 AND routine_id=$2) AS total,
  coalesce((SELECT jsonb_object_agg(status,n) FROM (SELECT ${column} AS status,count(*)::text n FROM occurrences
    WHERE user_id=$1 AND routine_id=$2 GROUP BY 1) counts),'{}'::jsonb) AS groups`;
}

// One local SQL step per transaction. No work survives outside the row lock.
export async function advanceHistoryMission(pool:AuthPool,sub:string,selectedTaskId?:string){
  if(!sub.trim()) throw Error("OWNER_REQUIRED");
  return tx(pool,async db=>{
    const {rows:[job]}=await db.query<Job>(`SELECT t.id,t.objective,p.strategy,t.user_id,t.status,p.id AS plan,p.version_no AS n,r.id AS routine,t.fence
      FROM tasks t JOIN users u ON t.user_id=u.id JOIN system_controls c ON c.user_id=u.id AND c.dispatch_enabled
      JOIN plan_versions p ON p.task_id=t.id AND p.user_id=u.id AND p.version_no=t.active_plan_version
      JOIN routines r ON r.user_id=u.id AND r.id::text=t.authorized_scope->>'routineId'
      WHERE u.status='ACTIVE' AND u.google_issuer=$1 AND u.google_sub=$2 AND t.kind='MISSION'
        AND t.status IN ('QUEUED','RUNNING') AND t.available_at<=now() AND t.lease_owner IS NULL
        AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL AND t.project_id IS NULL
        AND r.project_id IS NULL AND r.budget_microusd=0 AND t.objective=ANY($3::text[]) AND p.objective=t.objective
        AND t.acceptance=($4::jsonb->t.objective) AND p.criteria=t.acceptance AND p.constraints=t.authorized_scope
        AND t.authorized_scope=jsonb_build_object('read',true,'routineId',r.id::text)
        AND p.estimated_cost_microusd=0 AND p.version_no IN (1,2)
        AND p.planned_steps=CASE p.version_no WHEN 1 THEN CASE WHEN p.strategy='GROUPS_FIRST' THEN $7::jsonb ELSE $5::jsonb END ELSE $6::jsonb END
        ${selectedTaskId===undefined?"":"AND t.id=$8"}
      ORDER BY t.last_served_at NULLS FIRST,t.created_at,t.id LIMIT 1
      FOR UPDATE OF t SKIP LOCKED FOR SHARE OF u,c,r,p SKIP LOCKED`,
      [GOOGLE_ISSUER,sub,objectives,JSON.stringify(Object.fromEntries(objectives.map(o=>[o,criteriaFor(o)]))),JSON.stringify(graph(1).steps),JSON.stringify(graph(2).steps),JSON.stringify(graph(1,true).steps),...(selectedTaskId===undefined?[]:[selectedTaskId])]);
    if(!job) return null;
    const {id:task,user_id:user,n}=job;
    const {rows}=await db.query<Step>(`SELECT s.id,s.step_key,s.status,e.safe_metadata AS output,
      ARRAY(SELECT parent.step_key FROM step_dependencies d
        LEFT JOIN steps parent ON parent.id=d.depends_on_step_id AND parent.task_id=s.task_id
          AND parent.plan_version_id=s.plan_version_id AND parent.user_id=s.user_id
        WHERE d.step_id=s.id ORDER BY parent.step_key) AS deps
      FROM steps s
      LEFT JOIN audit_events e ON e.id::text=s.output_ref AND e.user_id=s.user_id AND e.resource_id=s.id::text
        AND e.event_type='MISSION_EVIDENCE'
      WHERE s.task_id=$1 AND s.user_id=$2 AND s.plan_version_id=$3 FOR UPDATE OF s`,[task,user,job.plan]);
    const criteria=criteriaFor(job.objective);
    const g=graph(n,job.strategy==="GROUPS_FIRST");
    const selection=selectLocalMissionSteps(g,rows.filter(s=>s.status==="COMPLETED"&&s.output).map(s=>s.step_key));
    const step=selection.kind==="READY"?rows.find(s=>s.step_key===selection.nextKeys[0] && s.status==="PENDING"):null;
    const consistent=g.steps.every(node=>{
      const stored=rows.find(s=>s.step_key===node.key);
      return stored && JSON.stringify(stored.deps)===JSON.stringify([...node.dependsOn].sort());
    });
    if(!consistent || !step || rows.length!==g.steps.length){
      await db.query("UPDATE tasks SET status='BLOCKED',reason_code='INVALID_GRAPH',version=version+1,updated_at=now() WHERE id=$1",[task]);
      await event(db,user,task,job.status,"BLOCKED","INVALID_GRAPH",null);
      return {task,next:"BLOCKED",reason:"INVALID_GRAPH"};
    }
    const key=step.step_key.split("_")[1];
    const args=[user,job.routine];
    let output:Record<string,unknown>,next="RUNNING",reason="STEP_COMPLETE",version=n;
    if(key==="total"){
      const counted=await db.query<{total:string}>("SELECT count(*)::text AS total FROM occurrences WHERE user_id=$1 AND routine_id=$2",args);
      output=counted.rows[0]!;
    }else{
      const {rows:[live]}=await db.query<{total:string;groups:Record<string,string>}>(snapshot(job.objective),args);
      if(!live) throw Error("NO_SNAPSHOT");
      output=key==="groups"?{groups:live.groups}:live;
      if(key==="verify"){
        const prior=Object.assign({},...rows.filter(s=>s.output).map(s=>s.output));
        const matches=prior.total===live.total && JSON.stringify(prior.groups)===JSON.stringify(live.groups)
          && Object.values(live.groups).reduce((a,b)=>a+BigInt(b),0n)===BigInt(live.total);
        output={...live,receipts:criteria.map(c=>({criterionId:c.criterionId,status:matches?"PASS":"UNKNOWN"}))};
        if(matches){next="COMPLETED";reason="VERIFIED";}
        else if(n===1){version=2;reason="REPLAN";await plan(db,user,task,2,job.plan);}
        else{next="BLOCKED";reason="UNSTABLE_COUNTS";}
      }
    }
    const proof=randomUUID();
    await db.query(`INSERT INTO audit_events(id,user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,$2,'SYSTEM','MISSION_EVIDENCE','STEP',$3,$4,clock_timestamp())`,[proof,user,step.id,output]);
    const fence=job.fence+1;
    await db.query(`INSERT INTO checkpoints(user_id,task_id,step_id,plan_version_id,fence,checkpoint_no,manifest_ref)
      VALUES($1,$2,$3,$4,$5,1,$6)`,[user,task,step.id,job.plan,fence,proof]);
    await db.query(`UPDATE steps SET status=$2,output_ref=$3,checkpoint_ref=$3,attempt_count=1,fence=$4,
      version=version+1,updated_at=now() WHERE id=$1`,[step.id,version!==n?"SUPERSEDED":next==="BLOCKED"?"BLOCKED":"COMPLETED",proof,fence]);
    await db.query(`UPDATE tasks SET status=$2,active_plan_version=$3,result_ref=$4,reason_code=$5,fence=$6,
      version=version+1,updated_at=now(),last_served_at=now() WHERE id=$1`,
      [task,next,version,next==="COMPLETED"?proof:null,reason,fence]);
    await event(db,user,task,job.status,next,reason,proof);
    return {task,next,reason};
  });
}

export async function readHistoryMission(pool:AuthPool,user:string,task:string){
  const {rows:[result]}=await pool.query(`SELECT t.id,t.version,t.status,t.reason_code AS reason,t.objective,
    t.active_plan_version AS "planVersion",p.strategy,p.criteria,
    (SELECT jsonb_agg(jsonb_build_object('key',s.step_key,'status',s.status) ORDER BY s.step_key)
      FROM steps s WHERE s.user_id=t.user_id AND s.task_id=t.id AND s.plan_version_id=p.id) AS steps,
    CASE WHEN t.status='COMPLETED' THEN e.safe_metadata END AS result
    FROM tasks t JOIN plan_versions p ON p.task_id=t.id AND p.user_id=t.user_id AND p.version_no=t.active_plan_version
    LEFT JOIN audit_events e ON e.id::text=t.result_ref AND e.user_id=t.user_id AND e.event_type='MISSION_EVIDENCE'
    WHERE t.user_id=$1 AND t.id=$2 AND t.kind='MISSION' AND t.objective=ANY($3::text[]) AND t.project_id IS NULL
      AND p.strategy IN ('SEPARATE_COUNTS','SINGLE_SNAPSHOT','GROUPS_FIRST')`,[user,task,objectives]);
  return result??null;
}

export async function listHistoryMissions(pool:AuthPool,user:string){
  return (await pool.query(`SELECT id,version,status,objective,created_at AS "createdAt",
    authorized_scope->>'routineId' AS "routineId" FROM tasks WHERE user_id=$1 AND kind='MISSION'
    AND project_id IS NULL AND objective=ANY($2::text[]) ORDER BY updated_at DESC,id LIMIT 30`,[user,objectives])).rows;
}

const change=z.object({action:z.enum(["pause","resume","cancel"]),expectedVersion:z.number().int().positive()}).strict();
export async function controlHistoryMission(pool:AuthPool,user:string,task:string,raw:unknown){
  const input=change.safeParse(raw);
  if(!input.success) throw new InvalidMission();
  const {action,expectedVersion}=input.data;
  return tx(pool,async db=>{
    const {rows:[row]}=await db.query<{status:string;version:number}>(`
      SELECT t.status,t.version FROM tasks t JOIN users u ON u.id=t.user_id
      JOIN plan_versions p ON p.task_id=t.id AND p.user_id=u.id AND p.version_no=t.active_plan_version
      WHERE u.id=$1 AND u.status='ACTIVE' AND t.id=$2 AND t.kind='MISSION' AND t.project_id IS NULL
        AND t.objective=ANY($3::text[]) AND p.strategy IN ('SEPARATE_COUNTS','SINGLE_SNAPSHOT','GROUPS_FIRST')
        AND t.lease_owner IS NULL FOR UPDATE OF t FOR SHARE OF u`,[user,task,objectives]);
    if(!row) return null;
    const next=action==="pause"?"PAUSED":action==="resume"?"QUEUED":"CANCELLED";
    if(row.status===next && row.version===expectedVersion) return row;
    const allowed=action==="resume"?["PAUSED"]:action==="pause"?["QUEUED","RUNNING"]:["QUEUED","RUNNING","PAUSED","BLOCKED"];
    if(row.version!==expectedVersion || !allowed.includes(row.status)) return null;
    await db.query(`UPDATE tasks SET status=$2::varchar,reason_code=$3,version=version+1,updated_at=now(),
      pause_requested_at=CASE WHEN $2='PAUSED' THEN now() END,
      cancel_requested_at=CASE WHEN $2='CANCELLED' THEN now() END WHERE id=$1`,[task,next,"OWNER_"+action.toUpperCase()]);
    if(action==="cancel") await db.query(`UPDATE steps SET status='CANCELLED',version=version+1,updated_at=now()
      WHERE task_id=$1 AND user_id=$2 AND status='PENDING'`,[task,user]);
    await event(db,user,task,row.status,next,"OWNER_"+action.toUpperCase(),null);
    return {status:next,version:row.version+1};
  });
}
