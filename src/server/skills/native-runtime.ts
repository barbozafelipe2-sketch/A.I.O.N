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
