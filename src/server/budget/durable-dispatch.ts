import {brainLockSql,legacyBrainLockSql} from "../queue/plain-chat-lane.js";
import {appendConversationEvent,lockConversation} from "../chat/events.js";
import {assertBoundBudgetBuckets,currentMissionPolicyMatches} from "./postgres-controls.js";
import type {AuthClient,AuthPool} from "../auth/identity.js";
import {validLateReceipt,verifyEntryHash,type DurableJournal,type JournalEntry} from "../journal/journal.js";
type Journal=DurableJournal&{getReceipt(operationId:string,attemptNo:number):Promise<JournalEntry|null>};
type Ref={userId:string;operationId:string;attemptNo:number;reservationId:string};
type Lease={worker:string;taskFence:number;stepFence:number};
type Row={params_hash:string;id:string;task_id:string;step_id:string;tool_id:string;risk:string;status:string;approval_id:string|null};
type Held={id:string;amount_microusd:string;pricing_version:string;status:string;attempt_no:number};
type Attempt={id:string;status:string;dispatch_authorized_epoch:number;dispatch_started_at:Date|null};
async function tx<T>(pool:AuthPool,fn:(db:AuthClient)=>Promise<T>):Promise<T>{
  const db=await pool.connect();try{await db.query("BEGIN");const r=await fn(db);await db.query("COMMIT");return r;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
type MissionToolBinding={id:string;paramsHash:string};
async function lock(db:AuthClient,ref:Ref,searchHash?:string,missionTool?:MissionToolBinding,legacyRecovery=false,recoverConversationId?:string){
  const {rows:[control]}=await db.query<{dispatch_enabled:boolean;control_epoch:number}>("SELECT dispatch_enabled,control_epoch FROM system_controls WHERE user_id=$1 FOR UPDATE",[ref.userId]);
  if(!control)throw Error("CONTROL_MISSING");
  // External tools use their existing operation and attempt fences. During
  // reconciliation release any brain lock held by an older runtime for this operation.
  const usesBrain=missionTool===undefined;
  let brain:{owner:string|null;fence:number}|undefined;
  // A pre-upgrade permit must settle against the exact lock it acquired.
  // The legacy name is never selected merely because another turn owns it.
  const {rows:[scope]}=usesBrain&&searchHash===undefined?await db.query<{lock_name:string}>(`
    SELECT COALESCE((SELECT l.lock_name FROM execution_locks l
      WHERE l.owner=o.id::text AND l.lock_name=(${legacyBrainLockSql()})),(${brainLockSql()})) AS lock_name
    FROM operations o JOIN tasks t ON t.user_id=o.user_id AND t.id=o.task_id
    WHERE o.user_id=$1 AND o.id=$2 AND o.tool_id='brain.generate'`,[ref.userId,ref.operationId]):{rows:[]};
  const brainLockName=scope?.lock_name??"brain";
  if(usesBrain){
    if(!legacyRecovery)await db.query("INSERT INTO execution_locks(lock_name) VALUES($1) ON CONFLICT(lock_name) DO NOTHING",[brainLockName]);
    ({rows:[brain]}=await db.query<{owner:string|null;fence:number}>("SELECT owner,fence FROM execution_locks WHERE lock_name=$1 FOR UPDATE",[brainLockName]));
  }else if(legacyRecovery){
    ({rows:[brain]}=await db.query<{owner:string|null;fence:number}>("SELECT owner,fence FROM execution_locks WHERE lock_name='brain' AND owner=$1 FOR UPDATE",[ref.operationId]));
  }
  if(recoverConversationId&&!await lockConversation(db,ref.userId,recoverConversationId))throw Error("CONVERSATION_MISSING");
  const {rows:[op]}=await db.query<Row>("SELECT id,task_id,step_id,params_hash,tool_id,risk,status,approval_id FROM operations WHERE user_id=$1 AND id=$2",[ref.userId,ref.operationId]);
  if((usesBrain&&!brain&&!legacyRecovery)||!op)throw Error("OPERATION_MISSING");
  const {rows:[task]}=await db.query<{status:string;lease_owner:string|null;fence:number;valid:boolean;allowed:boolean}>(
    "SELECT status,lease_owner,fence,COALESCE(lease_until>clock_timestamp(),false) AS valid,(pause_requested_at IS NULL AND cancel_requested_at IS NULL) AS allowed FROM tasks WHERE user_id=$1 AND id=$2 FOR UPDATE",[ref.userId,op.task_id]);
  const {rows:[step]}=await db.query<{status:string;kind:string;lease_owner:string|null;fence:number;valid:boolean}>(
    "SELECT status,kind,lease_owner,fence,COALESCE(lease_until>clock_timestamp(),false) AS valid FROM steps WHERE user_id=$1 AND id=$2 AND task_id=$3 FOR UPDATE",[ref.userId,op.step_id,op.task_id]);
  const {rows:[lockedOp]}=await db.query<Row>("SELECT id,task_id,step_id,params_hash,tool_id,risk,status,approval_id FROM operations WHERE user_id=$1 AND id=$2 FOR UPDATE",[ref.userId,ref.operationId]);
  if(!task||!step||!lockedOp||lockedOp.task_id!==op.task_id||lockedOp.step_id!==op.step_id)throw Error("OPERATION_SCOPE_CHANGED");
  // Default callers remain restricted to brain.generate. Only a matching
  // internally prepared public search can use the separate accounting path.
  const supported=missionTool!==undefined?["mission.artifact","mission.runner","mission.workspace_write","mission.image","capability.image","capability.drive"].includes(missionTool.id)&&lockedOp.tool_id===missionTool.id&&step.kind==="TOOL"&&lockedOp.params_hash===missionTool.paramsHash&&/^[a-f0-9]{64}$/.test(missionTool.paramsHash):searchHash===undefined ? lockedOp.tool_id==="brain.generate" && step.kind==="COGNITIVE"
    : lockedOp.tool_id==="gateway.web_search" && step.kind==="SEARCH" &&
      /^[a-f0-9]{64}$/.test(searchHash) && lockedOp.params_hash===searchHash;
  if(!supported||lockedOp.risk!==(missionTool&&missionTool.id!=="mission.artifact"?"MEDIUM":"LOW")||(lockedOp.approval_id!==null&&lockedOp.tool_id!=="mission.workspace_write"&&lockedOp.tool_id!=="mission.runner"&&lockedOp.tool_id!=="mission.image"&&!lockedOp.tool_id.startsWith("capability.")))throw Error("OPERATION_NOT_SUPPORTED");
  return {control,brain,brainLockName,usesBrain,op:lockedOp,task,step};
}
async function releaseBrain(db:AuthClient,operationId:string,brainLockName:string){
  if(brainLockName.startsWith("chat-turn:")){
    await db.query("DELETE FROM execution_locks WHERE lock_name=$2 AND owner=$1",[operationId,brainLockName]);
  }else{
    await db.query("UPDATE execution_locks SET owner=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE lock_name=$2 AND owner=$1",[operationId,brainLockName]);
  }
}
async function reservation(db:AuthClient,ref:Ref){
  const {rows:[r]}=await db.query<Held>("SELECT id,amount_microusd,pricing_version,status,attempt_no FROM budget_reservations WHERE user_id=$1 AND operation_id=$2 AND attempt_no=$3 AND id=$4 FOR UPDATE",[ref.userId,ref.operationId,ref.attemptNo,ref.reservationId]);
  const {rows:[a]}=await db.query<Attempt>("SELECT id,status,dispatch_authorized_epoch,dispatch_started_at FROM operation_attempts WHERE user_id=$1 AND operation_id=$2 AND attempt_no=$3 AND reservation_id=$4 FOR UPDATE",[ref.userId,ref.operationId,ref.attemptNo,ref.reservationId]);
  if(!r||!a)throw Error("RESERVATION_MISSING");return {r,a};
}
function assertEvidence(entry:JournalEntry|null,ref:Ref,kind:"INTENT"|"RECEIPT"){
  if(!entry||!verifyEntryHash(entry)||entry.kind!==kind||entry.operationId!==ref.operationId||entry.attemptNo!==ref.attemptNo||entry.metadata.reservationId!==ref.reservationId)throw Error("JOURNAL_EVIDENCE_REQUIRED");
  return entry;
}
function matchPrice(entry:JournalEntry,r:Held){
  if(entry.maxCostMicrousd!==Number(r.amount_microusd)||entry.metadata.pricingVersion!==r.pricing_version)throw Error("JOURNAL_PRICE_MISMATCH");
}
async function audit(db:AuthClient,ref:Ref,event:string,metadata:object){
  await db.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at) VALUES($1,'SYSTEM',$2,'OPERATION',$3,$4::jsonb,clock_timestamp())",[ref.userId,event,ref.operationId,JSON.stringify(metadata)]);
}
/** Internal candidate. Only trusted runtime code may call it. It cannot perform
 * network effects. The journal is independent of the SQL transaction.
 * A permit is consumed by a single durable RESERVED -> DISPATCHING transition.
 */
export class DurableDispatch{
  constructor(private readonly pool:AuthPool,private readonly journal:Journal,private readonly searchHash?:string,private readonly missionTool?:MissionToolBinding){}
  async authorize(ref:Ref,lease:Lease,quote:number,pricingVersion:string,guard?:(db:AuthClient)=>Promise<boolean>,consume?:(db:AuthClient,approvalId:string|null)=>Promise<boolean>):Promise<boolean>{
    const intent=assertEvidence(await this.journal.getIntent(ref.operationId,ref.attemptNo),ref,"INTENT");
    if(intent.state!=="RECORDED"||intent.maxCostMicrousd!==quote||intent.metadata.pricingVersion!==pricingVersion)return false;
    return tx(this.pool,async db=>{
      const {control,brain,brainLockName,usesBrain,op,task,step}=await lock(db,ref,this.searchHash,this.missionTool);
      if(!control.dispatch_enabled||(usesBrain&&brain?.owner!==null)||!["PREPARED","NOT_EXECUTED"].includes(op.status)||
        task.status!=="RUNNING"||step.status!=="RUNNING"||!task.valid||!step.valid||!task.allowed||
        task.lease_owner!==lease.worker||step.lease_owner!==lease.worker||task.fence!==lease.taskFence||step.fence!==lease.stepFence)return false;
      const {rows:[scope]}=await db.query<{project_id:string|null;kind:string}>("SELECT project_id,kind FROM tasks WHERE user_id=$1 AND id=$2",[ref.userId,op.task_id]);
      if(!scope)return false;
      if(scope.project_id&&scope.kind==="CHAT"){
        const {rows:[active]}=await db.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE",[ref.userId,scope.project_id]);
        if(!active)return false;
      }
      const {rows:[root]}=await db.query("SELECT t.id FROM tasks t WHERE t.user_id=$1 AND t.id=$2 AND (t.deadline_at IS NULL OR t.deadline_at>clock_timestamp()) AND "+"(t.root_task_id IS NULL OR (t.parent_task_id=t.root_task_id AND EXISTS(\n  SELECT 1 FROM tasks parent JOIN steps ms ON ms.user_id=parent.user_id AND ms.task_id=parent.id\n  JOIN plan_versions pv ON pv.user_id=parent.user_id AND pv.task_id=parent.id AND pv.id=ms.plan_version_id AND pv.version_no=parent.active_plan_version\n  WHERE parent.user_id=t.user_id AND parent.id=t.root_task_id AND parent.kind='MISSION'\n    AND parent.authorized_scope='{\"objectiveExecutor\":\"COGNITIVE_MISSION_V1\",\"effect\":\"NONE\"}'::jsonb\n    AND parent.status='QUEUED' AND parent.pause_requested_at IS NULL AND parent.cancel_requested_at IS NULL\n    AND (parent.deadline_at IS NULL OR parent.deadline_at>clock_timestamp())\n    AND ms.status='RUNNING' AND t.authorized_scope=jsonb_build_object('kind','COGNITIVE_MISSION_STEP_V1','missionId',parent.id::text,'stepId',ms.id::text)\n    AND ms.input_ref::jsonb->>'childId'=t.id::text)))",[ref.userId,op.task_id]);
      if(!root)return false;
      if(guard&&!await guard(db))return false;
      const {r,a}=await reservation(db,ref);
      matchPrice(intent,r);
      if(r.status!=="HELD"||a.status!=="RESERVED"||a.dispatch_started_at!==null||a.dispatch_authorized_epoch!==control.control_epoch)return false;
      const binding=await assertBoundBudgetBuckets(db,ref.userId,r.id,op.id,quote);
      if(!await currentMissionPolicyMatches(db,ref.userId,binding))return false;
      if((op.tool_id==="mission.workspace_write"||op.tool_id==="mission.runner"||op.tool_id==="mission.image"||op.tool_id.startsWith("capability."))&&(!op.approval_id||!consume))return false;
      if(consume&&!await consume(db,op.approval_id))return false;
      if(usesBrain)await db.query("UPDATE execution_locks SET owner=$1,fence=fence+1,lease_until=NULL,updated_at=clock_timestamp() WHERE lock_name=$2",[ref.operationId,brainLockName]);
      await db.query("UPDATE operation_attempts SET status='DISPATCHING',started_at=clock_timestamp(),dispatch_started_at=clock_timestamp() WHERE id=$1",[a.id]);
      await db.query("UPDATE operations SET status='DISPATCHING',version=version+1,updated_at=clock_timestamp() WHERE id=$1",[op.id]);
      await audit(db,ref,"DISPATCH_AUTHORIZED",{reservationId:r.id,epoch:control.control_epoch,taskFence:lease.taskFence,stepFence:lease.stepFence});
      return true;
    });
  }
  /** Uncertainty preserves the hold and operation fence. Actual model calls also keep the brain lock. */
  async markUncertain(ref:Ref):Promise<void>{
    await tx(this.pool,async db=>{
      const {brain,brainLockName,usesBrain,op}=await lock(db,ref,this.searchHash,this.missionTool,true);
      const {r,a}=await reservation(db,ref);
      if(r.status==="UNCERTAIN"&&a.status==="UNCERTAIN"){
        if(!usesBrain&&brain?.owner===op.id)await releaseBrain(db,op.id,brainLockName);
        return;
      }
      if((usesBrain&&brain?.owner!==op.id)||op.status!=="DISPATCHING"||r.status!=="HELD"||a.status!=="DISPATCHING"||!a.dispatch_started_at)throw Error("NOT_IN_FLIGHT");
      await db.query("UPDATE budget_reservations SET status='UNCERTAIN' WHERE id=$1",[r.id]);
      await db.query("UPDATE operation_attempts SET status='UNCERTAIN' WHERE id=$1",[a.id]);
      await db.query("UPDATE operations SET status='UNCERTAIN',version=version+1 WHERE id=$1",[op.id]);
      await db.query("UPDATE tasks SET status='RECONCILING',reason_code='EFFECT_UNCERTAIN',version=version+1,lease_owner=NULL,lease_until=NULL WHERE user_id=$1 AND id=$2 AND status='RUNNING'",[ref.userId,op.task_id]);
      await db.query("UPDATE steps SET status='RECONCILING',version=version+1,lease_owner=NULL,lease_until=NULL WHERE user_id=$1 AND id=$2 AND status='RUNNING'",[ref.userId,op.step_id]);
      if(!usesBrain&&brain?.owner===op.id)await releaseBrain(db,op.id,brainLockName);
      await audit(db,ref,"DISPATCH_UNCERTAIN",{reservationId:r.id});
    });
  }
  /** Reconcile an already-persisted, confirmed provider receipt. Unknown
   * cost is not zero. The exact original buckets are used even after midnight.
   * This records the expense, not task completion or verified model output.
   */
  async settle(ref:Ref,missingChatOutput?:{taskId:string;conversationId:string}):Promise<{duplicate:boolean;overrun:boolean}>{
    const original=assertEvidence(await this.journal.getReceipt(ref.operationId,ref.attemptNo),ref,"RECEIPT");
    let receipt=original;
    if(original.state==="UNCERTAIN"){
      const late=await this.journal.getLateReceipt?.(ref.operationId,ref.attemptNo);
      if(!late)throw Error("CONFIRMED_COST_REQUIRED");
      const intent=assertEvidence(await this.journal.getIntent(ref.operationId,ref.attemptNo),ref,"INTENT");
      if(!validLateReceipt(late,original,intent))throw Error("LATE_RECEIPT_EVIDENCE_INVALID");
      receipt=late;
    }
    const actual=receipt.metadata.actualMicrousd,accuracy=receipt.metadata.accuracy;
    if(receipt.state!=="CONFIRMED"||typeof actual!=="number"||!Number.isSafeInteger(actual)||actual<0||
      (accuracy!=="REPORTED"&&accuracy!=="VERIFIED"&&accuracy!=="ESTIMATED"))throw Error("CONFIRMED_COST_REQUIRED");
    return tx(this.pool,async db=>{
      const {control,brain,brainLockName,usesBrain,op}=await lock(db,ref,this.searchHash,this.missionTool,true,missingChatOutput?.conversationId);
      const eventKey="settle:"+ref.operationId+":"+ref.attemptNo;
      const {rows:[prior]}=await db.query<{reservation_id:string;amount_microusd:string;accuracy:string}>("SELECT reservation_id,amount_microusd,accuracy FROM cost_ledger WHERE user_id=$1 AND event_key=$2",[ref.userId,eventKey]);
      if(prior){
        if(prior.reservation_id!==ref.reservationId||Number(prior.amount_microusd)!==actual||prior.accuracy!==accuracy)throw Error("SETTLEMENT_CONFLICT");
        return {duplicate:true,overrun:actual>receipt.maxCostMicrousd};
      }
      if((usesBrain&&brain?.owner!==op.id)||!["DISPATCHING","UNCERTAIN"].includes(op.status))throw Error("NOT_IN_FLIGHT");
      const {ids,enforceLimits}=await assertBoundBudgetBuckets(db,ref.userId,ref.reservationId,op.id,receipt.maxCostMicrousd);
      // Lock original buckets before locking the reservation.
      for(const id of ids){
        const {rows}=await db.query("SELECT id FROM budget_buckets WHERE user_id=$1 AND id=$2 FOR UPDATE",[ref.userId,id]);
        if(rows.length!==1)throw Error("BUCKET_MISSING");
      }
      const {r,a}=await reservation(db,ref);matchPrice(receipt,r);
      if(!["HELD","UNCERTAIN"].includes(r.status)||!["DISPATCHING","UNCERTAIN"].includes(a.status)||!a.dispatch_started_at)throw Error("RESERVATION_NOT_IN_FLIGHT");
      for(const id of ids){
        const {rows}=await db.query("UPDATE budget_buckets SET reserved_microusd=reserved_microusd-$3,spent_microusd=spent_microusd+$4,version=version+1 WHERE user_id=$1 AND id=$2 AND reserved_microusd>=$3 RETURNING id",[ref.userId,id,r.amount_microusd,actual]);
        if(rows.length!==1)throw Error("BUCKET_MISMATCH");
      }
      await db.query("INSERT INTO cost_ledger(user_id,reservation_id,operation_id,attempt_id,category,amount_microusd,entry_type,accuracy,pricing_version,occurred_at,event_key) VALUES($1,$2,$3,$4,$9,$5,'CHARGE',$6,$7,clock_timestamp(),$8)",[ref.userId,r.id,op.id,a.id,actual,accuracy,r.pricing_version,eventKey,this.missionTool?(this.missionTool.id==="capability.image"||this.missionTool.id==="mission.image")?"IMAGE":this.missionTool.id==="capability.drive"?"DRIVE":this.missionTool.id==="mission.runner"?"RUNNER":this.missionTool.id==="mission.artifact"?"ARTIFACT":"WORKSPACE":this.searchHash===undefined?"BRAIN":"SEARCH"]);
      await db.query("UPDATE budget_reservations SET status='SETTLED',settled_at=clock_timestamp() WHERE id=$1",[r.id]);
      await db.query("UPDATE operation_attempts SET status='CONFIRMED',finished_at=clock_timestamp() WHERE id=$1",[a.id]);
      await db.query("UPDATE operations SET status='CONFIRMED',version=version+1 WHERE id=$1",[op.id]);
      if(missingChatOutput){
        // Accounting and the missing-output disposition are atomic. A failed
        // projection rolls the ledger, reservation and lock transition back.
        if(!control.dispatch_enabled||this.searchHash!==undefined||this.missionTool!==undefined||op.task_id!==missingChatOutput.taskId||op.status!=="UNCERTAIN")
          throw Error("MISSING_CHAT_OUTPUT_SCOPE_CHANGED");
        const {rows:[ended]}=await db.query<{version:number;status:string;result_ref:string|null}>(`
          UPDATE tasks t SET status=CASE WHEN t.cancel_requested_at IS NOT NULL THEN 'CANCELLED' ELSE 'PARTIAL' END,
            reason_code='CHAT_RESPONSE_UNAVAILABLE',lease_owner=NULL,lease_until=NULL,
            fence=fence+1,version=version+1,updated_at=clock_timestamp()
          WHERE t.user_id=$1 AND t.id=$2 AND t.conversation_id=$3 AND t.kind='CHAT'
            AND t.project_id IS NULL AND t.root_task_id IS NULL
            AND t.status='RECONCILING' AND t.pause_requested_at IS NULL AND (t.lease_until IS NULL OR t.lease_until<=clock_timestamp())
            AND EXISTS(SELECT 1 FROM steps s JOIN plan_versions p ON p.user_id=s.user_id AND p.task_id=s.task_id AND p.id=s.plan_version_id
              WHERE s.user_id=t.user_id AND s.task_id=t.id AND s.id=$4 AND s.kind='COGNITIVE' AND s.status='RECONCILING'
                AND p.version_no=t.active_plan_version AND (s.lease_until IS NULL OR s.lease_until<=clock_timestamp()))
            AND NOT EXISTS(SELECT 1 FROM checkpoints cp WHERE cp.user_id=t.user_id AND cp.task_id=t.id AND cp.step_id=$4)
             AND (CASE WHEN t.result_ref IS NULL THEN NOT EXISTS(SELECT 1 FROM messages m
               WHERE m.user_id=t.user_id AND m.conversation_id=t.conversation_id
                 AND m.reply_to_id=t.source_message_id AND m.role='ASSISTANT')
               ELSE EXISTS(SELECT 1 FROM messages m WHERE m.user_id=t.user_id AND m.conversation_id=t.conversation_id
                 AND m.id::text=t.result_ref AND m.project_id IS NULL AND m.role='ASSISTANT'
                 AND m.reply_to_id=t.source_message_id AND m.status='STREAMING') END)
            AND NOT EXISTS(SELECT 1 FROM operations other WHERE other.user_id=t.user_id AND other.task_id=t.id AND
              (other.status IN ('DISPATCHING','UNCERTAIN') OR EXISTS(SELECT 1 FROM budget_reservations r
                WHERE r.user_id=other.user_id AND r.operation_id=other.id AND r.status IN ('HELD','UNCERTAIN'))))
          RETURNING version,status,result_ref`,[ref.userId,op.task_id,missingChatOutput.conversationId,op.step_id]);
        if(!ended)throw Error("MISSING_CHAT_OUTPUT_SCOPE_CHANGED");
        await db.query("UPDATE steps SET status='DONE',lease_owner=NULL,lease_until=NULL,fence=fence+1,version=version+1 WHERE user_id=$1 AND id=$2",[ref.userId,op.step_id]);
        if(ended.result_ref){
          const {rows:[partial]}=await db.query<{version:number}>(`UPDATE messages SET status='PARTIAL',version=version+1,
            updated_at=clock_timestamp() WHERE user_id=$1 AND conversation_id=$2 AND id=$3
              AND status='STREAMING' AND project_id IS NULL RETURNING version`,[ref.userId,missingChatOutput.conversationId,ended.result_ref]);
          if(!partial)throw Error("MISSING_CHAT_OUTPUT_SCOPE_CHANGED");
          await appendConversationEvent(db,{userId:ref.userId,conversationId:missingChatOutput.conversationId,
            eventType:"MESSAGE_PARTIAL",entityId:ended.result_ref,entityVersion:partial.version});
        }
        await appendConversationEvent(db,{userId:ref.userId,conversationId:missingChatOutput.conversationId,
          eventType:ended.status==="CANCELLED"?"TASK_RECOVERED":"TASK_PARTIAL",entityId:op.task_id,entityVersion:ended.version});
      }
      if(brain?.owner===op.id)await releaseBrain(db,op.id,brainLockName);
      const overrun=actual>Number(r.amount_microusd);
      if(overrun&&enforceLimits)await db.query("UPDATE system_controls SET dispatch_enabled=false,control_epoch=control_epoch+1,reason='BUDGET_OVERRUN',changed_by='system',updated_at=clock_timestamp() WHERE user_id=$1",[ref.userId]);
      await audit(db,ref,"COST_SETTLED",{reservationId:r.id,actualMicrousd:actual,overrun});
      return {duplicate:false,overrun};
    });
  }
}

