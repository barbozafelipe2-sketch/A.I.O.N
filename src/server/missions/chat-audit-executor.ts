import {createHash,randomUUID} from "node:crypto";
import {z} from "zod";
import type {AuthPool} from "../auth/identity.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";
import {appendConversationEvent,lockConversation} from "../chat/events.js";
import {selectObjectiveSteps,validateObjectivePlan} from "./objective-plan.js";
import {findInternalObjective,internalObjectiveScopes,isChatAuditPlan} from "./chat-audit-contract.js";
import {dispatchInternalRead,internalToolVersion} from "../queue/internal-tools.js";

const table=z.object({
  observedAt:z.string().datetime(),
  groups:z.array(z.object({status:z.string().regex(/^[A-Z_]{1,32}$/),count:z.number().int().min(1).max(50)}).strict()).max(50)
}).strict();
const digest=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
const stamped=z.object({task:z.string().uuid(),plan:z.string().uuid(),snapshot:table,digest:z.string().regex(/^[0-9a-f]{64}$/)}).strict();
type Job={id:string;conversation_id:string;user_id:string;plan:string;steps:unknown;acceptance:unknown;version:number;fence:number;expired:boolean};
type Step={id:string;step_key:string;kind:string;status:string;deps:(string|null)[];evidence:unknown};

export async function advanceChatAuditObjective(pool:AuthPool,ownerSub:string,selectedTaskId?:string){
  if(!ownerSub.trim())return false;
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const {rows:[owner]}=await db.query<{id:string}>(`
      SELECT u.id FROM users u JOIN system_controls c ON c.user_id=u.id AND c.dispatch_enabled
      WHERE u.google_issuer=$1 AND u.google_sub=$2 AND u.status='ACTIVE' FOR SHARE OF u,c
    `,[GOOGLE_ISSUER,ownerSub]);
    if(!owner){await db.query("COMMIT");return false;}
    const {rows:[candidate]}=await db.query<{id:string;conversation_id:string;executor:string}>(`
      SELECT t.id,t.conversation_id,t.authorized_scope->>'objectiveExecutor' AS executor FROM tasks t JOIN conversations c ON c.id=t.conversation_id
        AND c.user_id=t.user_id AND c.kind='MAIN'
      WHERE t.user_id=$1 AND t.kind='MISSION' AND t.project_id IS NULL AND t.authorized_scope=ANY($2::jsonb[])
        AND t.status='QUEUED' AND t.available_at<=clock_timestamp() AND t.lease_owner IS NULL
        AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
        ${selectedTaskId===undefined?"":"AND t.id=$3"}
      ORDER BY CASE WHEN coalesce(t.eligible_wait_since,t.created_at)<clock_timestamp()-interval '60 seconds' THEN 0 ELSE 1 END,
        t.last_served_at NULLS FIRST,t.priority,t.deadline_at NULLS LAST,t.created_at,t.id LIMIT 1
    `,[owner.id,internalObjectiveScopes.map(scope=>JSON.stringify(scope)),...(selectedTaskId===undefined?[]:[selectedTaskId])]);
    if(!candidate||!await lockConversation(db,owner.id,candidate.conversation_id)){await db.query("COMMIT");return false;}
    const registration=findInternalObjective(candidate.executor);
    if(!registration){await db.query("COMMIT");return false;}
    const {rows:[job]}=await db.query<Job>(`
      SELECT t.id,t.conversation_id,t.user_id,p.id AS plan,p.planned_steps AS steps,
        t.acceptance,t.version,t.fence,coalesce(t.deadline_at<=clock_timestamp(),false) AS expired
      FROM tasks t JOIN plan_versions p ON p.user_id=t.user_id AND p.task_id=t.id AND p.version_no=t.active_plan_version
      WHERE t.id=$1 AND t.user_id=$2 AND t.conversation_id=$3 AND t.kind='MISSION'
        AND t.project_id IS NULL AND t.authorized_scope=$4::jsonb AND t.status='QUEUED'
        AND t.available_at<=clock_timestamp() AND t.lease_owner IS NULL AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
        AND p.version_no=1 AND p.estimated_cost_microusd=0
      FOR UPDATE OF t
    `,[candidate.id,owner.id,candidate.conversation_id,JSON.stringify(registration.scope)]);
    if(!job){await db.query("COMMIT");return false;}
    const finish=async(status:"QUEUED"|"BLOCKED"|"COMPLETED",reason:string,ref:string|null)=>{
      const {rows:[task]}=await db.query<{version:number}>(`
        UPDATE tasks SET status=$3,reason_code=$4,result_ref=$5,last_served_at=clock_timestamp(),
          version=version+1,fence=fence+1,updated_at=clock_timestamp()
        WHERE user_id=$1 AND id=$2 AND version=$6 RETURNING version
      `,[owner.id,job.id,status,reason,ref,job.version]);
      if(!task)throw Error("OBJECTIVE_TASK_CHANGED");
      await db.query(`INSERT INTO task_events(user_id,task_id,event_seq,event_type,from_status,to_status,actor_type,reason_code,evidence_ref)
        SELECT $1,$2,COALESCE(max(event_seq),0)+1,'MISSION_TRANSITION','QUEUED',$3,'SYSTEM',$4,$5 FROM task_events WHERE user_id=$1 AND task_id=$2`,
        [owner.id,job.id,status,reason,ref]);
      await appendConversationEvent(db,{userId:owner.id,conversationId:job.conversation_id,
        eventType:status==="BLOCKED"?"TASK_BLOCKED":status==="COMPLETED"?"TASK_COMPLETED":"TASK_QUEUED",
        entityId:job.id,entityVersion:task.version});
      await db.query("COMMIT");return true;
    };
    if(job.expired)return await finish("BLOCKED","OBJECTIVE_DEADLINE_EXPIRED",null);
    const plan=validateObjectivePlan({schemaVersion:1,steps:job.steps});
    const criteria=z.array(z.string()).safeParse(job.acceptance);
    if(plan.kind!=="VALID"||!criteria.success||!isChatAuditPlan(plan.plan,criteria.data,registration.criteria))
      return await finish("BLOCKED","OBJECTIVE_CONTRACT_CHANGED",null);
    const {rows}=await db.query<Step>(`
      SELECT s.id,s.step_key,s.kind,s.status,e.safe_metadata AS evidence,
        ARRAY(SELECT parent.step_key FROM step_dependencies d
          LEFT JOIN steps parent ON parent.id=d.depends_on_step_id AND parent.user_id=s.user_id
            AND parent.task_id=s.task_id AND parent.plan_version_id=s.plan_version_id
          WHERE d.step_id=s.id ORDER BY parent.step_key) AS deps
      FROM steps s
      LEFT JOIN audit_events e ON e.id::text=s.output_ref AND e.user_id=s.user_id
        AND e.resource_id=s.id::text AND e.event_type='OBJECTIVE_CHAT_AUDIT_EVIDENCE'
      WHERE s.user_id=$1 AND s.task_id=$2 AND s.plan_version_id=$3 FOR UPDATE OF s
    `,[owner.id,job.id,job.plan]);
    const collect=rows.find(s=>s.step_key==="v1_collect"),verify=rows.find(s=>s.step_key==="v1_verify");
    if(rows.length!==2||!collect||!verify||collect.kind!=="DETERMINISTIC"||verify.kind!=="VERIFY"||
      collect.deps.length!==0||verify.deps.length!==1||verify.deps[0]!==collect.step_key||
      !["READY","DONE"].includes(collect.status)||verify.status!=="READY")
      return await finish("BLOCKED","OBJECTIVE_GRAPH_CHANGED",null);
    const pick=selectObjectiveSteps(plan.plan,collect.status==="DONE"?["collect"]:[]);
    if(pick.kind!=="READY"||pick.nextKeys.length!==1||pick.nextKeys[0]!== (collect.status==="DONE"?"verify":"collect"))
      return await finish("BLOCKED","OBJECTIVE_GRAPH_CHANGED",null);
    const save=async(stepId:string,payload:unknown)=>{
      const id=randomUUID();
      await db.query(`INSERT INTO audit_events(id,user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
        VALUES($1,$2,'SYSTEM','OBJECTIVE_CHAT_AUDIT_EVIDENCE','STEP',$3,$4::jsonb,clock_timestamp())`,[id,owner.id,stepId,JSON.stringify(payload)]);
      await db.query(`INSERT INTO checkpoints(user_id,task_id,step_id,plan_version_id,fence,checkpoint_no,manifest_ref)
        VALUES($1,$2,$3,$4,$5,1,$6)`,[owner.id,job.id,stepId,job.plan,job.fence+1,id]);
      await db.query(`UPDATE steps SET status='DONE',output_ref=$3,checkpoint_ref=$3,version=version+1,updated_at=clock_timestamp()
        WHERE user_id=$1 AND id=$2 AND status='READY'`,[owner.id,stepId,id]);
    };
    if(collect.status==="READY"){
      const histories=await dispatchInternalRead(db,{toolId:registration.toolId,schemaVersion:internalToolVersion,args:{}},
        {scope:{userId:owner.id,conversationId:job.conversation_id,taskId:job.id},channel:"APPROVED_OBJECTIVE",enabled:true});
      const grouped=new Map<string,number>();
      for(const row of histories)grouped.set(row.status,(grouped.get(row.status)??0)+1);
      const groups=[...grouped].sort(([a],[b])=>a.localeCompare(b,"en")).map(([status,count])=>({status,count}));
      const snapshot=table.parse({observedAt:new Date().toISOString(),groups});
      await save(collect.id,{task:job.id,plan:job.plan,snapshot,digest:digest(JSON.stringify(snapshot))});
      return await finish("QUEUED","OBJECTIVE_SNAPSHOT_SAVED",null);
    }
    const proof=stamped.safeParse(collect.evidence);
    if(!proof.success||proof.data.task!==job.id||proof.data.plan!==job.plan||
      digest(JSON.stringify(proof.data.snapshot))!==proof.data.digest)
      return await finish("BLOCKED","OBJECTIVE_EVIDENCE_INVALID",null);
    const prior=proof.data.snapshot;
    const total=prior.groups.reduce((n,g)=>n+g.count,0);
    if(total>50||new Set(prior.groups.map(g=>g.status)).size!==prior.groups.length)
      return await finish("BLOCKED","OBJECTIVE_EVIDENCE_INVALID",null);
    const message=randomUUID();
    const key=registration.receiptPrefix+job.id;
    const {rows:[receipt]}=await db.query(`
      INSERT INTO inbox_receipts(user_id,event_key,result_ref,processed_at)
      VALUES($1,$2,$3,clock_timestamp()) ON CONFLICT(event_key) DO NOTHING RETURNING id
    `,[owner.id,key,message]);
    if(!receipt)throw Error("OBJECTIVE_RECEIPT_CONFLICT");
    const labels=prior.groups.map(g=>g.status+": "+g.count).join(", ");
    const body=registration.resultPrefix+": "+total+" tarefa(s) na amostra de até 50."
      +(labels?" Estados no momento da coleta: "+labels+".":"")
      +" Coleta: "+prior.observedAt+". Nenhuma tarefa foi executada por esta leitura.";
    const {rows:[projection]}=await db.query<{version:number}>(`
      INSERT INTO messages(id,user_id,conversation_id,role,content_text,status,seq)
      SELECT $1,$2,$3,'SYSTEM_EVENT',$4,'COMPLETE',coalesce(max(seq),0)+1
      FROM messages WHERE user_id=$2 AND conversation_id=$3 RETURNING version
    `,[message,owner.id,job.conversation_id,body]);
    if(!projection)throw Error("OBJECTIVE_RESULT_MISSING");
    await save(verify.id,{digest:proof.data.digest,total,receiptKey:key,checks:registration.criteria});
    await appendConversationEvent(db,{userId:owner.id,conversationId:job.conversation_id,eventType:"MESSAGE_COMPLETED",entityId:message,entityVersion:projection.version});
    return await finish("COMPLETED","OBJECTIVE_RECEIPT_VERIFIED",message);
  }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}
  finally{db.release();}
}
