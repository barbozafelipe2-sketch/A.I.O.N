import {randomUUID} from "node:crypto";
import {z} from "zod";
import type {AuthPool,AuthClient} from "../auth/identity.js";
import {validateObjectivePlan,selectObjectiveSteps,buildReplan,type ObjectivePlan} from "./objective-plan.js";
import {objectiveText} from "./objective-text.js";
import {findInternalObjective,isChatAuditPlan,type InternalObjectiveExecutor} from "./chat-audit-contract.js";

// F04 general objective missions. Unlike history.ts (a two-objective fixture
// runner), this service persists any validated objective plan: steps carry
// dependencies, deadlines and priorities; replans carry completed steps
// verbatim so executed actions are never repeated; resume is read-only and
// derives the next steps from persisted state. Dispatch/execution stays with
// the existing queue machinery — this module owns admission, replanning and
// the resume view only.

const canonicalInstant=z.string().refine(value=>{
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))return false;
  const epoch=Date.parse(value);
  return Number.isFinite(epoch)&&new Date(epoch).toISOString()===value;
},"Expected a canonical UTC instant");
const createRequest=z.object({
  clientRequestId:z.string().uuid(),
  projectId:z.string().uuid().optional(),
  title:z.string().trim().min(1).max(200),
  // Same shared sanity ceiling as the cognitive intake (objective-text.ts):
  // the objective is stored in plan_versions, never injected into prompts,
  // so no segmentation is needed here — only the named, non-truncating cap.
  objective:objectiveText,
  acceptance:z.array(z.string().trim().min(1).max(500)).min(1).max(32),
  plan:z.unknown(),
  priority:z.number().int().min(1).max(5).optional(),
  deadlineAt:canonicalInstant.optional(),
}).strict();
const replanRequest=z.object({
  clientRequestId:z.string().uuid(),
  replacement:z.unknown(),
  reason:z.string().trim().min(1).max(500).optional(),
}).strict();

export class InvalidObjectiveMission extends Error{}

async function tx<T>(pool:AuthPool,work:(db:AuthClient)=>Promise<T>){
  const db=await pool.connect();
  try{await db.query("BEGIN");const result=await work(db);await db.query("COMMIT");return result;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}
  finally{db.release();}
}
async function event(db:AuthClient,user:string,task:string,from:string|null,to:string,reason:string,ref:string|null){
  await db.query(`INSERT INTO task_events(user_id,task_id,event_seq,event_type,from_status,to_status,actor_type,reason_code,evidence_ref)
    SELECT $1,$2,coalesce(max(event_seq),0)+1,'MISSION_TRANSITION',$3,$4,'SYSTEM',$5,$6
    FROM task_events WHERE task_id=$2`,[user,task,from,to,reason,ref]);
}
async function admit(db:AuthClient,user:string,route:string,requestId:string,payload:unknown,responseRef:string):Promise<boolean>{
  const inserted=await db.query(`INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,response_ref,status)
    VALUES($1,$2,$3,encode(sha256(convert_to($4,'UTF8')),'hex'),$5,'COMPLETED')
    ON CONFLICT DO NOTHING RETURNING request_id`,[user,route,requestId,JSON.stringify(payload),responseRef]);
  return inserted.rows.length>0;
}
async function priorRef(db:AuthClient,user:string,route:string,requestId:string,payload:unknown):Promise<string|null>{
  const {rows:[old]}=await db.query<{response_ref:string}>(`SELECT response_ref FROM api_idempotency WHERE user_id=$1
    AND route_key=$2 AND request_id=$3 AND payload_hash=encode(sha256(convert_to($4,'UTF8')),'hex')`,
    [user,route,requestId,JSON.stringify(payload)]);
  return old?.response_ref??null;
}

const prefixed=(version:number,key:string)=>`v${version}_${key}`;
const unprefix=(version:number,stepKey:string)=>stepKey.startsWith(`v${version}_`)?stepKey.slice(`v${version}_`.length):stepKey;

async function insertPlan(db:AuthClient,user:string,task:string,version:number,previousId:string|null,
  plan:ObjectivePlan,meta:{objective:string;criteria:string[];strategy:string;reason:string},
  completed:{keys:ReadonlySet<string>;refs:Map<string,{outputRef:string|null;checkpointRef:string|null}>}){
  const planId=randomUUID();
  await db.query(`INSERT INTO plan_versions(id,user_id,task_id,version_no,previous_version_id,objective,
    expected_result,criteria,dependencies,constraints,hypotheses,strategy,alternatives,planned_steps,
    schema_version,estimated_cost_microusd,review_condition,reason)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'[]','[]',$10,'[]',$11,1,0,'OWNER_REQUEST',$12)`,
    [planId,user,task,version,previousId,meta.objective,meta.criteria[0]??meta.objective,JSON.stringify(meta.criteria),
     JSON.stringify(plan.steps.map(s=>s.dependsOn)),meta.strategy,JSON.stringify(plan.steps),meta.reason]);
  const ids=new Map<string,string>();
  for(const s of plan.steps){
    const stepId=randomUUID();
    ids.set(s.key,stepId);
    const carried=completed.keys.has(s.key);
    const refs=carried?completed.refs.get(s.key):undefined;
    await db.query(`INSERT INTO steps(id,user_id,task_id,plan_version_id,step_key,kind,status,deadline_at,output_ref,checkpoint_ref)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [stepId,user,task,planId,prefixed(version,s.key),s.kind,carried?"DONE":"READY",
       s.deadlineAt??null,refs?.outputRef??null,refs?.checkpointRef??null]);
  }
  for(const s of plan.steps){
    for(const dep of s.dependsOn)
      await db.query("INSERT INTO step_dependencies(user_id,task_id,step_id,depends_on_step_id) VALUES($1,$2,$3,$4)",
        [user,task,ids.get(s.key),ids.get(dep)]);
  }
  return planId;
}

export async function createObjectiveMission(pool:AuthPool,user:string,raw:unknown,
  execution?:Readonly<{kind:InternalObjectiveExecutor;conversationId:string}>):Promise<string|null>{
  const parsed=createRequest.safeParse(raw);
  if(!parsed.success) throw new InvalidObjectiveMission();
  const data=parsed.data;
  const validated=validateObjectivePlan(data.plan);
  if(validated.kind!=="VALID") throw new InvalidObjectiveMission(validated.reason);
  const plan=validated.plan;
  const registration=execution?findInternalObjective(execution.kind):undefined;
  if(execution&&(!registration||!isChatAuditPlan(plan,data.acceptance,registration.criteria)||
    !z.string().uuid().safeParse(execution.conversationId).success)) throw new InvalidObjectiveMission("UNREGISTERED_EXECUTION_PLAN");
  const identity={...data,plan,...(execution?{execution}:{})};
  return tx(pool,async db=>{
    const {rows:[owner]}=await db.query(`SELECT id FROM users WHERE id=$1 AND status='ACTIVE' FOR SHARE`,[user]);
    if(!owner) return null;
    if(execution){
      const {rows:[conversation]}=await db.query(
        "SELECT id FROM conversations WHERE id=$1 AND user_id=$2 AND kind='MAIN' FOR SHARE",
        [execution.conversationId,user]);
      if(!conversation)return null;
    }
    if(data.projectId){
      const {rows:[project]}=await db.query(
        "SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE",
        [user,data.projectId]);
      if(!project)return null;
    }
    const task=randomUUID();
    if(!await admit(db,user,"MISSION_OBJECTIVE_V1",data.clientRequestId,identity,task))
      return priorRef(db,user,"MISSION_OBJECTIVE_V1",data.clientRequestId,identity);
    await db.query(`INSERT INTO tasks(id,user_id,kind,title,objective,acceptance,authorized_scope,status,priority,deadline_at,active_plan_version,eligible_wait_since,conversation_id,project_id)
      VALUES($1,$2,'MISSION',$3,$4,$5,$8::jsonb,'QUEUED',$6,$7,1,now(),$9,$10)`,
      [task,user,data.title,data.objective,JSON.stringify(data.acceptance),data.priority??3,data.deadlineAt??null,
        JSON.stringify(registration?.scope??{}),execution?.conversationId??null,data.projectId??null]);
    await insertPlan(db,user,task,1,null,plan,
      {objective:data.objective,criteria:data.acceptance,strategy:"OBJECTIVE_PLAN",reason:"OWNER_REQUEST"},
      {keys:new Set(),refs:new Map()});
    await event(db,user,task,null,"QUEUED","OWNER_REQUEST",null);
    return task;
  });
}

type PersistedStep={step_key:string;kind:string;status:string;output_ref:string|null;checkpoint_ref:string|null};
async function loadActivePlan(db:AuthClient,user:string,task:string,lock:boolean){
  const {rows:[head]}=await db.query<{id:string;status:string;active_plan_version:number;version:number;authorized_scope:{objectiveExecutor?:string}|null}>(
    `SELECT id,status,active_plan_version,version,authorized_scope FROM tasks WHERE user_id=$1 AND id=$2 AND kind='MISSION'${lock?" FOR UPDATE":""}`,[user,task]);
  if(!head) return null;
  const version=head.active_plan_version;
  const {rows:[pv]}=await db.query<{id:string;planned_steps:ObjectivePlan["steps"]}>(
    `SELECT id,planned_steps FROM plan_versions WHERE user_id=$1 AND task_id=$2 AND version_no=$3`,[user,task,version]);
  if(!pv) return null;
  const {rows:steps}=await db.query<PersistedStep>(
    `SELECT step_key,kind,status,output_ref,checkpoint_ref FROM steps
     WHERE user_id=$1 AND task_id=$2 AND plan_version_id=$3 ORDER BY created_at`,[user,task,pv.id]);
  const keyOf=(stepKey:string)=>unprefix(version,stepKey);
  const planSteps=pv.planned_steps;
  const completedKeys=steps.filter(s=>s.status==="DONE"||s.status==="COMPLETED").map(s=>keyOf(s.step_key));
  const refs=new Map<string,{outputRef:string|null;checkpointRef:string|null}>();
  for(const s of steps) if(s.status==="DONE"||s.status==="COMPLETED")
    refs.set(keyOf(s.step_key),{outputRef:s.output_ref,checkpointRef:s.checkpoint_ref});
  return {head,version,planId:pv.id,planSteps,completedKeys,refs};
}

export async function replanObjectiveMission(pool:AuthPool,user:string,taskId:string,raw:unknown):Promise<string|null>{
  const parsed=replanRequest.safeParse(raw);
  if(!parsed.success) throw new InvalidObjectiveMission();
  const data=parsed.data;
  return tx(pool,async db=>{
    const loaded=await loadActivePlan(db,user,taskId,true);
    if(!loaded||typeof loaded.head.authorized_scope?.objectiveExecutor==="string") return null;
    // A new plan is not authority to abandon an in-flight or uncertain effect.
    // The task row is already locked, so cooperating workers cannot claim it
    // between this inspection and the version transition.
    if(!["QUEUED","PAUSED","BLOCKED"].includes(loaded.head.status))throw new InvalidObjectiveMission("REPLAN_REQUIRES_QUIESCENT_TASK");
    const {rows:[busy]}=await db.query<{busy:boolean}>(`
      SELECT EXISTS(SELECT 1 FROM tasks WHERE user_id=$1 AND id=$2 AND lease_owner IS NOT NULL)
      OR EXISTS(SELECT 1 FROM steps WHERE user_id=$1 AND task_id=$2 AND status IN ('RUNNING','RECONCILING'))
      OR EXISTS(SELECT 1 FROM operations WHERE user_id=$1 AND task_id=$2 AND status IN ('DISPATCHING','UNCERTAIN'))
      OR EXISTS(SELECT 1 FROM operations o JOIN budget_reservations b ON b.user_id=o.user_id AND b.operation_id=o.id WHERE o.user_id=$1 AND o.task_id=$2 AND b.status IN ('HELD','UNCERTAIN')) AS busy
    `,[user,taskId]);
    if(!busy||busy.busy)throw new InvalidObjectiveMission("REPLAN_EFFECT_PENDING");
    if(!await admit(db,user,"MISSION_OBJECTIVE_REPLAN_V1",data.clientRequestId,{taskId,replacement:data.replacement},taskId))
      return priorRef(db,user,"MISSION_OBJECTIVE_REPLAN_V1",data.clientRequestId,{taskId,replacement:data.replacement});
    const previous:ObjectivePlan={schemaVersion:1,steps:loaded.planSteps};
    const built=buildReplan(previous,loaded.completedKeys,data.replacement);
    if(built.kind!=="READY") throw new InvalidObjectiveMission(built.reason);
    const nextVersion=loaded.version+1;
    await db.query(`UPDATE steps SET status='SUPERSEDED',version=version+1,updated_at=now()
      WHERE user_id=$1 AND task_id=$2 AND plan_version_id=$3 AND status NOT IN ('DONE','COMPLETED','SUPERSEDED')`,
      [user,taskId,loaded.planId]);
    const {rows:[taskRow]}=await db.query<{objective:string;acceptance:string[]}>(
      `SELECT objective,acceptance FROM tasks WHERE user_id=$1 AND id=$2`,[user,taskId]);
    await insertPlan(db,user,taskId,nextVersion,loaded.planId,built.plan,
      {objective:taskRow?.objective??"",criteria:taskRow?.acceptance??[],strategy:"OBJECTIVE_PLAN",reason:data.reason??"OWNER_REPLAN"},
      {keys:new Set(built.carriedKeys),refs:loaded.refs});
    await db.query(`UPDATE tasks SET active_plan_version=$3,version=version+1,updated_at=now() WHERE user_id=$1 AND id=$2`,
      [user,taskId,nextVersion]);
    await event(db,user,taskId,loaded.head.status,loaded.head.status,data.reason??"OWNER_REPLAN",null);
    return taskId;
  });
}

export type ObjectiveMissionView={
  taskId:string;status:string;planVersion:number;
  completedKeys:string[];
  nextSteps:{key:string;kind:string;priority:number;deadlineAt:string|null}[];
  complete:boolean;
};
export async function resumeObjectiveMission(pool:AuthPool,user:string,taskId:string):Promise<ObjectiveMissionView|null>{
  const db=await pool.connect();
  try{
    const loaded=await loadActivePlan(db,user,taskId,false);
    if(!loaded) return null;
    const plan:ObjectivePlan={schemaVersion:1,steps:loaded.planSteps};
    const selection=selectObjectiveSteps(plan,loaded.completedKeys);
    if(selection.kind==="INVALID") throw new InvalidObjectiveMission(selection.reason);
    const byKey=new Map(plan.steps.map(s=>[s.key,s]));
    return {
      taskId,status:loaded.head.status,planVersion:loaded.version,
      completedKeys:loaded.completedKeys,
      nextSteps:selection.kind==="READY"?selection.nextKeys.map(key=>{
        const s=byKey.get(key)!;
        return {key,kind:s.kind,priority:s.priority??3,deadlineAt:s.deadlineAt??null};
      }):[],
      complete:selection.kind==="COMPLETE",
    };
  } finally { db.release(); }
}
