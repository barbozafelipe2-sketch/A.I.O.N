import {z} from "zod";
import {publicChatTaskReason} from "../chat/public-task-reason.js";
import {createHash,randomUUID} from "node:crypto";
import type {AuthClient,AuthPool} from "../auth/identity.js";
import type {AuthSql} from "../auth/postgres.js";
import {createSkillExecutionGate,type SkillUsageRecord} from "./execution.js";
import {createSkillRegistry} from "./registry.js";

export const taskSkillId="task-management";
export const taskSkillTool="aion_skill_task_status";
const registry=createSkillRegistry();
const pin=registry.get(taskSkillId)?.source;
const handlerVersion="aion.native.task-status.v1";
const required=["tasks:read"] as const;
const skillIdentity=()=>pin?Object.freeze({
  sourceSha256:pin.sha256,
  handlerVersion,
  sourceRef:handlerVersion+":"+pin.revision+":"+pin.sha256,
}):null;

type Version={
  id:string;version:number;status:string;content_hash:string;
  source_ref:string;approval_ref:string|null;granted_permissions:unknown;
};
async function latest(db:AuthSql,userId:string,lock:""| "FOR SHARE OF v" | "FOR UPDATE OF v"=""){
  const {rows:[row]}=await db.query<Version>(`
    SELECT v.id,v.version,v.status,v.content_hash,v.source_ref,v.approval_ref,v.granted_permissions
    FROM skill_versions v JOIN users u ON u.id=v.user_id AND u.status='ACTIVE'
    WHERE v.user_id=$1 AND v.skill_id=$2 ORDER BY v.version DESC LIMIT 1 ${lock}
  `,[userId,taskSkillId]);
  return row;
}
export async function approvedTaskSkill(db:AuthSql,userId:string,lock=false){
  const identity=skillIdentity(),row=await latest(db,userId,lock?"FOR SHARE OF v":"");
  if(!identity||!row||row.status!=="APPROVED"||row.content_hash!==identity.sourceSha256||
    row.source_ref!==identity.sourceRef||!row.approval_ref||JSON.stringify(row.granted_permissions)!==JSON.stringify(required))return null;
  const event=await db.query(`
    SELECT id FROM audit_events WHERE id::text=$3 AND user_id=$1 AND actor_type='USER'
      AND event_type='NATIVE_SKILL_APPROVED' AND resource_type='SKILL' AND resource_id=$2
      AND safe_metadata->>'version'=$4 AND safe_metadata->>'sourceRef'=$5
  `,[userId,taskSkillId,row.approval_ref,String(row.version),identity.sourceRef]);
  return event.rows.length===1?Object.freeze({approvalRef:row.approval_ref,version:row.version}):null;
}
export async function describeTaskSkill(db:AuthSql,userId:string){
  const row=await latest(db,userId);
  const current=await approvedTaskSkill(db,userId);
  const identity=skillIdentity();
  const {rows:[sample]}=await db.query<{runs:number;withResult:number}>(`
    SELECT count(*)::int AS runs,(count(*) FILTER (WHERE events.metric='1'))::int AS "withResult"
    FROM (SELECT safe_metadata->>'utility' AS metric FROM audit_events
      WHERE user_id=$1 AND event_type='SKILL_USED' AND resource_type='SKILL' AND resource_id=$2
      ORDER BY occurred_at DESC,id DESC LIMIT 50) events
  `,[userId,taskSkillId]);
  return {skillId:taskSkillId,handlerVersion,sourceSha256:identity?.sourceSha256??null,
    permissions:required,version:row?.version??0,approved:current?.version===(row?.version??0),
    recentUse:{limit:50,runs:sample?.runs??0,withResult:sample?.withResult??0,
      metric:"NONEMPTY_SCOPED_RESULT",incrementalToolCostMicrousd:0}};
}
export async function changeTaskSkill(pool:AuthPool,userId:string,input:{
  action:"APPROVE"|"REVOKE";expectedVersion:number;sourceSha256?:string;handlerVersion?:string;reviewed?:boolean;
}){
  const identity=skillIdentity();
  if(!identity||input.action==="APPROVE"&&(!input.reviewed||input.sourceSha256!==identity.sourceSha256||input.handlerVersion!==handlerVersion))
    return null;
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    // The existing index allocates names globally. Serialize revision numbers
    // but do not grant one tenant's records to any other tenant.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["aion.native.skill:"+taskSkillId]);
    const {rows:[owner]}=await db.query("SELECT id FROM users WHERE id=$1 AND status='ACTIVE' FOR SHARE",[userId]);
    const prior=owner?await latest(db,userId,"FOR UPDATE OF v"):undefined;
    if(!owner||(prior?.version??0)!==input.expectedVersion||
      (input.action==="REVOKE"&&prior?.status!=="APPROVED")){
      await db.query("ROLLBACK");return null;
    }
    const {rows:[number]}=await db.query<{version:number}>(
      "SELECT coalesce(max(version),0)+1 AS version FROM skill_versions WHERE skill_id=$1",[taskSkillId]);
    if(!number||!Number.isSafeInteger(number.version))throw Error("NATIVE_SKILL_VERSION_UNAVAILABLE");
    if(prior?.status==="APPROVED")await db.query("UPDATE skill_versions SET status='RETIRED' WHERE id=$1 AND user_id=$2",[prior.id,userId]);
    const approval=randomUUID(),active=input.action==="APPROVE";
    await db.query(`INSERT INTO audit_events(id,user_id,actor_type,actor_id,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1,$2,'USER',$2::uuid::text,$3,'SKILL',$4,$5::jsonb,clock_timestamp())`,
      [approval,userId,active?"NATIVE_SKILL_APPROVED":"NATIVE_SKILL_REVOKED",taskSkillId,
        JSON.stringify({version:number.version,sourceRef:identity.sourceRef,previousVersion:prior?.version??null,review:"OWNER_ATTESTED"})]);
    await db.query(`INSERT INTO skill_versions(user_id,skill_id,version,content_hash,source_ref,approval_ref,granted_permissions,status)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
      [userId,taskSkillId,number.version,identity.sourceSha256,identity.sourceRef,active?approval:null,
        JSON.stringify(active?required:[]),active?"APPROVED":"RETIRED"]);
    await db.query("COMMIT");
    return {skillId:taskSkillId,version:number.version,approved:active};
  }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}
  finally{db.release();}
}

async function record(db:AuthClient,usage:SkillUsageRecord){
  await db.query(`INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,correlation_id,
     safe_metadata,occurred_at) VALUES($1,'SYSTEM','aion-native-skills',$2,'SKILL',$3,$4,$5::jsonb,$6)`,
    [usage.userId,usage.eventType,usage.skillId,usage.taskId,
      JSON.stringify({approvalRef:usage.approvalRef,denialReason:usage.denialReason,
        grantedPermissions:usage.grantedPermissions,costMicrousd:0}),usage.occurredAt]);
}

/** Runs only within the chat receipt transaction. The allowlisted handler
 * is injected by AION, never read/copied from upstream skill instructions. */
export async function runApprovedTaskSkill<T extends readonly unknown[]>(db:AuthClient,input:{
  userId:string;taskId:string;approvalRef:string;version:number;
},runNative:()=>Promise<T>){
  const current=await approvedTaskSkill(db,input.userId,true);
  const gate=createSkillExecutionGate({
    homologation:{homologationFor:async id=>id===taskSkillId&&current&&current.approvalRef===input.approvalRef&&current.version===input.version?
      {status:"APPROVED",approvalRef:current.approvalRef,grantedPermissions:required}:null},
    usage:{recordUsage:entry=>record(db,entry)},
  });
  const binding=await gate.bindTaskSkills({userId:input.userId,taskId:input.taskId,trigger:"tasks",requestedPermissions:required});
  if(!binding.authorized.some(item=>item.record.id===taskSkillId))return null;
  const result=await runNative();
  const count=result.length;
  const digest=createHash("sha256").update(JSON.stringify(result)).digest("hex");
  await db.query(`INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,correlation_id,
    safe_metadata,occurred_at) VALUES($1,'SYSTEM','aion-native-skills','SKILL_USED','SKILL',$2,$3,$4::jsonb,clock_timestamp())`,
    [input.userId,taskSkillId,input.taskId,
      JSON.stringify({version:input.version,approvalRef:input.approvalRef,handlerVersion,digest,resultCount:count,
        utility:count===0?0:1,utilityBasis:"NONEMPTY_SCOPED_RESULT",costMicrousd:0})]);
  return result;
}


const statusRoute="NATIVE_TASK_SKILL_STATUS_V1";
const statusAdapter="aion.native.owner-mission-status.v1";
const opaqueId=z.string().uuid();
const statusResult=z.object({taskId:opaqueId,taskVersion:z.number().int().positive(),
  status:z.enum(["QUEUED","RUNNING","WAITING_USER","WAITING_APPROVAL","WAITING_EXTERNAL","WAITING_BUDGET","RETRY_SCHEDULED","RECONCILING","PAUSED","BLOCKED","PARTIAL","FAILED","COMPLETED","CANCELLED"]),
  reason:z.string().nullable()}).strict();
const ownerReceipt=z.object({skillId:z.literal(taskSkillId),adapter:z.literal(statusAdapter),handlerVersion:z.literal(handlerVersion),
  sourceSha256:z.string().regex(/^[a-f0-9]{64}$/),approvalRef:opaqueId,approvalVersion:z.number().int().positive(),
  result:statusResult,resultSha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const statusRequest=z.object({requestId:opaqueId,taskId:opaqueId,expectedVersion:z.number().int().positive()}).strict();
const statusDigest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Explicit, status-only invocation for one existing owned main-chat mission.
 * It reuses the current native Task Management grant without offering a new
 * model tool, and persists the deterministic result with its approval pin. */
export async function readApprovedMissionStatus(pool:AuthPool,userId:string,sessionId:string,value:unknown){
  const input=statusRequest.parse(value),identity=skillIdentity();
  if(!identity)return {kind:"UNAVAILABLE" as const};
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    const {rows:[owner]}=await db.query(`SELECT c.user_id FROM system_controls c
      JOIN users u ON u.id=c.user_id AND u.status='ACTIVE'
      JOIN sessions s ON s.user_id=u.id AND s.id=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      WHERE c.user_id=$1 AND c.dispatch_enabled FOR UPDATE OF c FOR SHARE OF s`,[userId,sessionId]);
    if(!owner){await db.query("ROLLBACK");return {kind:"UNAVAILABLE" as const};}
    const {rows:[task]}=await db.query<{id:string;version:number;status:string;reason_code:string|null}>(`
      SELECT t.id,t.version,t.status,t.reason_code FROM tasks t
      JOIN conversations c ON c.id=t.conversation_id AND c.user_id=t.user_id AND c.kind='MAIN'
      WHERE t.id=$2 AND t.user_id=$1 AND t.project_id IS NULL AND t.kind='MISSION' FOR SHARE OF t`,[userId,input.taskId]);
    if(!task){await db.query("ROLLBACK");return {kind:"NOT_FOUND" as const};}
    const approved=await approvedTaskSkill(db,userId,true);
    if(!approved||approved.version!==input.expectedVersion){await db.query("ROLLBACK");return {kind:"APPROVAL_CHANGED" as const};}
    const payloadHash=statusDigest([statusAdapter,input.taskId,approved.version,approved.approvalRef,identity.sourceRef]);
    const {rows:[prior]}=await db.query<{status:string;payload_hash:string;response_ref:string|null}>(
      "SELECT status,payload_hash,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3 FOR UPDATE",[userId,statusRoute,input.requestId]);
    if(prior){
      if(prior.status!=="COMPLETE"||prior.payload_hash!==payloadHash||!prior.response_ref){
        await db.query("ROLLBACK");return {kind:"CONFLICT" as const};
      }
      const saved=ownerReceipt.parse(JSON.parse(prior.response_ref));
      if(saved.result.taskId!==input.taskId||saved.approvalRef!==approved.approvalRef||saved.approvalVersion!==approved.version||
        saved.sourceSha256!==identity.sourceSha256||saved.resultSha256!==statusDigest(saved.result))throw Error("SKILL_RECEIPT_INTEGRITY");
      await db.query("COMMIT");return {kind:"OK" as const,receipt:saved,replayed:true};
    }
    const {rows:[rate]}=await db.query<{count:number}>(`SELECT count(*)::int AS count FROM (
      SELECT id FROM audit_events WHERE user_id=$1 AND event_type='NATIVE_SKILL_STATUS_RECEIPT'
        AND occurred_at>clock_timestamp()-interval '1 minute' LIMIT 12) recent`,[userId]);
    if(!rate||rate.count>=12){await db.query("ROLLBACK");return {kind:"RATE_LIMIT" as const};}
    const exact=statusResult.parse({taskId:task.id,taskVersion:task.version,status:task.status,reason:publicChatTaskReason(task.reason_code)});
    const result=await runApprovedTaskSkill(db,{userId,taskId:task.id,...approved},async()=>[exact]);
    if(!result?.[0]){await db.query("COMMIT");return {kind:"APPROVAL_CHANGED" as const};}
    const receipt=ownerReceipt.parse({skillId:taskSkillId,adapter:statusAdapter,handlerVersion,
      sourceSha256:identity.sourceSha256,approvalRef:approved.approvalRef,approvalVersion:approved.version,
      result:result[0],resultSha256:statusDigest(result[0])});
    await db.query(`INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,status,response_ref)
      VALUES($1,$2,$3,$4,'COMPLETE',$5)`,[userId,statusRoute,input.requestId,payloadHash,JSON.stringify(receipt)]);
    await db.query(`INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,correlation_id,safe_metadata,occurred_at)
      VALUES($1,'SYSTEM','NATIVE_SKILL_STATUS_RECEIPT','SKILL',$2,$3,$4::jsonb,clock_timestamp())`,[userId,taskSkillId,input.requestId,
        JSON.stringify({taskId:task.id,approvalRef:approved.approvalRef,version:approved.version,taskVersion:task.version,resultSha256:receipt.resultSha256,adapter:statusAdapter})]);
    await db.query("COMMIT");return {kind:"OK" as const,receipt,replayed:false};
  }catch(error){await db.query("ROLLBACK").catch(()=>undefined);throw error;}finally{db.release();}
}
