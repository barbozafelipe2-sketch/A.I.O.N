import { createHash } from "node:crypto";
import type { AuthClient, AuthPool } from "../auth/identity.js";
import { canTransition } from "./state-machine.js";

const kind="AION_F02_INTERNAL_PROOF_V1";
const admissionRoute="INTERNAL_MISSION_PROOF_V1";
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const keys=["READ","TRANSFORM","VERIFY"] as const;
type Key=typeof keys[number];
const hash=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
type Claim={userId:string;taskId:string;worker:string;fence:number;stepId:string;stepFence:number;key:Key;planId:string};
async function tx<T>(pool:AuthPool, work:(db:AuthClient)=>Promise<T>):Promise<T>{
  const db=await pool.connect();
  try{await db.query("BEGIN");const value=await work(db);await db.query("COMMIT");return value;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
/** Keep the account active for the entire atomic fixture transition. */
async function lockActiveOwner(db:AuthClient,userId:string){
  const {rows}=await db.query("SELECT id FROM users WHERE id=$1 AND status='ACTIVE' FOR SHARE",[userId]);
  return rows.length===1;
}
async function audit(db:AuthClient,userId:string,taskId:string,event:string,metadata:object){
  await db.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at) VALUES ($1,'SYSTEM',$2,'TASK',$3,$4::jsonb,clock_timestamp())",
    [userId,event,taskId,JSON.stringify(metadata)]);
}
/** Test-only proof; no hosted route, arbitrary tool, provider or filesystem.
 * Input references an existing owned message. Every effect is in one DB
 * transaction, so an expired lease is recoverable without external replay.
 */
export async function createInternalMission(pool:AuthPool,userId:string,messageId:string,clientRequestId?:string):Promise<string>{
  const requestId=clientRequestId?.toLowerCase();
  if(requestId!==undefined&&!uuid.test(requestId))throw Error("MISSION_REQUEST_INVALID");
  const requestHash=hash(JSON.stringify([kind,messageId.toLowerCase()]));
  return tx(pool,async db=>{
    if(!await lockActiveOwner(db,userId))throw Error("MISSION_OWNER_INACTIVE");
    const {rows:[source]}=await db.query<{version:number;content_text:string}>("SELECT version,content_text FROM messages WHERE id=$1 AND user_id=$2 AND role='USER' AND content_text IS NOT NULL FOR SHARE",[messageId,userId]);
    if(!source)throw Error("SOURCE_NOT_FOUND");
    if(requestId){
      const {rows:[reserved]}=await db.query(`
        INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,status)
        VALUES($1,$2,$3,$4,'PENDING') ON CONFLICT(user_id,route_key,request_id) DO NOTHING RETURNING request_id
      `,[userId,admissionRoute,requestId,requestHash]);
      if(!reserved){
        const {rows:[prior]}=await db.query<{payload_hash:string;status:string;response_ref:string|null}>(
          "SELECT payload_hash,status,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3",
          [userId,admissionRoute,requestId]);
        if(prior?.payload_hash!==requestHash)throw Error("MISSION_REQUEST_CONFLICT");
        if(prior.status!=="COMPLETE"||!prior.response_ref||!uuid.test(prior.response_ref))throw Error("MISSION_RECEIPT_INVALID");
        return prior.response_ref;
      }
    }
    const {rows:[task]}=await db.query<{id:string}>(`
      INSERT INTO tasks(user_id,kind,title,objective,acceptance,authorized_scope,status,source_message_id,active_plan_version)
      VALUES ($1,'MISSION','Internal fixture','Verify owned text',$2::jsonb,$3::jsonb,'QUEUED',$4,1) RETURNING id
    `,[userId,JSON.stringify({criteria:["source hash","word count","verified result"]}),JSON.stringify({kind,sourceVersion:source.version,sourceHash:hash(source.content_text)}),messageId]);
    if(!task)throw Error("TASK_MISSING");
    const {rows:[plan]}=await db.query<{id:string}>(`
      INSERT INTO plan_versions(user_id,task_id,version_no,objective,expected_result,criteria,dependencies,constraints,hypotheses,strategy,alternatives,planned_steps,schema_version,estimated_cost_microusd,review_condition,reason)
      VALUES($1,$2,1,'Verify owned text','Checksum and word count','["checksum","word count"]','[]','["no network"]','[]','deterministic','[]',$3::jsonb,1,0,'verify result','F02 proof') RETURNING id
    `,[userId,task.id,JSON.stringify(keys)]);
    if(!plan)throw Error("PLAN_MISSING");
    for(const key of keys)await db.query("INSERT INTO steps(user_id,task_id,plan_version_id,step_key,kind,status) VALUES ($1,$2,$3,$4,$5,'READY')",[userId,task.id,plan.id,key,key==="VERIFY"?"VERIFY":"DETERMINISTIC"]);
    if(requestId)await db.query(`
      UPDATE api_idempotency SET status='COMPLETE',response_ref=$4
      WHERE user_id=$1 AND route_key=$2 AND request_id=$3
    `,[userId,admissionRoute,requestId,task.id]);
    await audit(db,userId,task.id,"INTERNAL_MISSION_CREATED",{planId:plan.id});
    return task.id;
  });
}
export async function claimInternalMission(pool:AuthPool,userId:string,taskId:string,worker:string):Promise<Claim|null>{
  if(!/^fixture-[a-z0-9-]{1,64}$/.test(worker))throw Error("FIXTURE_ONLY");
  return tx(pool,async db=>{
    if(!await lockActiveOwner(db,userId))return null;
    const {rows:[task]}=await db.query<{status:"QUEUED"|"RUNNING";fence:number;active_plan_version:number}>(`
      SELECT status,fence,active_plan_version FROM tasks WHERE user_id=$1 AND id=$2 AND kind='MISSION'
      AND authorized_scope->>'kind'=$3 AND available_at<=clock_timestamp()
      AND cancel_requested_at IS NULL AND pause_requested_at IS NULL
      AND (status='QUEUED' OR (status='RUNNING' AND lease_until<=clock_timestamp() AND lease_owner LIKE 'fixture-%'))
      FOR UPDATE SKIP LOCKED
    `,[userId,taskId,kind]);
    if(!task)return null;
    const {rows:[plan]}=await db.query<{id:string}>(
      "SELECT id FROM plan_versions WHERE user_id=$1 AND task_id=$2 AND version_no=$3 FOR SHARE",[userId,taskId,task.active_plan_version]);
    if(!plan)return null;
    if(task.status==="RUNNING"){
      // Only this DB-only fixture is safe to recover directly after expiry.
      await db.query("UPDATE steps SET status='READY',lease_owner=NULL,lease_until=NULL,version=version+1 WHERE user_id=$1 AND task_id=$2 AND status='RUNNING' AND plan_version_id=$3",[userId,taskId,plan.id]);
      await audit(db,userId,taskId,"INTERNAL_LEASE_RECOVERED",{fence:task.fence});
    }else if(!canTransition("QUEUED","RUNNING",{authorized:true,reason:"fixture",dependenciesReady:true,leaseValid:true,reservationValid:true}))throw Error("TRANSITION_DENIED");
    const {rows:[step]}=await db.query<{id:string;step_key:Key;plan_version_id:string;fence:number}>(`
      SELECT id,step_key,plan_version_id,fence FROM steps WHERE user_id=$1 AND task_id=$2 AND status='READY' AND plan_version_id=$3
      ORDER BY CASE step_key WHEN 'READ' THEN 1 WHEN 'TRANSFORM' THEN 2 WHEN 'VERIFY' THEN 3 ELSE 4 END LIMIT 1 FOR UPDATE
    `,[userId,taskId,plan.id]);
    if(!step||!keys.includes(step.step_key))throw Error("STEP_MISSING");
    const {rows:[lease]}=await db.query<{fence:number}>(`
      UPDATE tasks SET status='RUNNING',lease_owner=$3,lease_until=clock_timestamp()+interval '30 seconds',fence=fence+1,version=version+1,updated_at=clock_timestamp()
      WHERE user_id=$1 AND id=$2 RETURNING fence
    `,[userId,taskId,worker]);
    if(!lease)throw Error("LEASE_MISSING");
    const {rows:[stepLease]}=await db.query<{fence:number}>(`
      UPDATE steps SET status='RUNNING',lease_owner=$3,lease_until=clock_timestamp()+interval '30 seconds',fence=fence+1,version=version+1
      WHERE user_id=$1 AND id=$2 RETURNING fence
    `,[userId,step.id,worker]);
    if(!stepLease)throw Error("STEP_LEASE_MISSING");
    return {userId,taskId,worker,fence:lease.fence,stepId:step.id,stepFence:stepLease.fence,key:step.step_key,planId:step.plan_version_id};
  });
}
type Manifest={sourceHash:string;words?:number;verified?:boolean};
async function blockInternalClaim(db:AuthClient,claim:Claim,reason:"MISSION_SOURCE_CHANGED"|"MISSION_CHECKPOINT_INVALID"|"MISSION_OWNER_INACTIVE"){
  const {userId,taskId,stepId,key}=claim;
  if(!canTransition("RUNNING","BLOCKED",{authorized:true,reason}))throw Error("TRANSITION_DENIED");
  await db.query("UPDATE steps SET status='WAITING',lease_owner=NULL,lease_until=NULL,version=version+1 WHERE user_id=$1 AND task_id=$2 AND id=$3",[userId,taskId,stepId]);
  await db.query("UPDATE tasks SET status='BLOCKED',reason_code=$3,lease_owner=NULL,lease_until=NULL,version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2",[userId,taskId,reason]);
  await audit(db,userId,taskId,reason==="MISSION_SOURCE_CHANGED"?"INTERNAL_MISSION_SOURCE_BLOCKED":reason==="MISSION_OWNER_INACTIVE"?"INTERNAL_MISSION_OWNER_BLOCKED":"INTERNAL_MISSION_CHECKPOINT_BLOCKED",{step:key});
  return {kind:"BLOCKED"} as const;
}
export async function finishInternalStep(pool:AuthPool,claim:Claim){
  if(!/^fixture-[a-z0-9-]{1,64}$/.test(claim.worker))throw Error("FIXTURE_ONLY");
  return tx(pool,async db=>{
    const {userId,taskId,worker,fence,stepId,stepFence,key,planId}=claim;
    const ownerActive=await lockActiveOwner(db,userId);
    const {rows:[task]}=await db.query<{source_message_id:string;source_version:string|null;source_hash:string|null}>(`
      SELECT t.source_message_id,t.authorized_scope->>'sourceVersion' AS source_version,t.authorized_scope->>'sourceHash' AS source_hash
      FROM tasks t JOIN plan_versions p ON p.user_id=t.user_id AND p.task_id=t.id AND p.version_no=t.active_plan_version
      WHERE t.user_id=$1 AND t.id=$2 AND t.status='RUNNING'
        AND t.lease_owner=$3 AND t.fence=$4 AND t.lease_until>clock_timestamp() AND t.authorized_scope->>'kind'=$5
        AND t.pause_requested_at IS NULL AND t.cancel_requested_at IS NULL AND p.id=$6 FOR UPDATE OF t
    `,[userId,taskId,worker,fence,kind,planId]);
    if(!task)return {kind:"STALE"} as const;
    const {rows:[step]}=await db.query<{id:string}>(`
      SELECT id FROM steps WHERE user_id=$1 AND task_id=$2 AND id=$3 AND status='RUNNING' AND lease_owner=$4
      AND fence=$5 AND lease_until>clock_timestamp() AND step_key=$6 AND plan_version_id=$7 FOR UPDATE
    `,[userId,taskId,stepId,worker,stepFence,key,planId]);
    if(!step)return {kind:"STALE"} as const;
    if(!ownerActive)return blockInternalClaim(db,claim,"MISSION_OWNER_INACTIVE");
    const {rows:[source]}=await db.query<{content_text:string;version:number}>(
      "SELECT content_text,version FROM messages WHERE id=$1 AND user_id=$2 AND role='USER' AND content_text IS NOT NULL FOR SHARE",[task.source_message_id,userId]);
    const digest=source?hash(source.content_text):null;
    if(!source||!digest||String(source.version)!==task.source_version||digest!==task.source_hash)
      return blockInternalClaim(db,claim,"MISSION_SOURCE_CHANGED");
    const words=source.content_text.trim().split(/\s+/).filter(Boolean).length;
    let manifest:Manifest={sourceHash:digest};
    if(key!=="READ"){
      const prev=key==="TRANSFORM"?"READ":"TRANSFORM";
      const {rows:[prior]}=await db.query<{manifest_ref:string}>(`
        SELECT c.manifest_ref FROM checkpoints c JOIN steps s ON s.id=c.step_id AND s.user_id=c.user_id
          AND s.task_id=c.task_id AND s.plan_version_id=c.plan_version_id
        WHERE c.user_id=$1 AND c.task_id=$2 AND s.step_key=$3 AND s.status='DONE' AND c.plan_version_id=$4
          AND c.id::text=s.checkpoint_ref AND c.id::text=s.output_ref AND c.fence=s.fence AND c.checkpoint_no=1
      `,[userId,taskId,prev,planId]);
      if(!prior)return blockInternalClaim(db,claim,"MISSION_CHECKPOINT_INVALID");
      let data:Manifest|null;
      try{data=JSON.parse(prior.manifest_ref) as Manifest|null;}
      catch{return blockInternalClaim(db,claim,"MISSION_CHECKPOINT_INVALID");}
      if(data?.sourceHash!==digest||(key==="VERIFY"&&data.words!==words))
        return blockInternalClaim(db,claim,"MISSION_CHECKPOINT_INVALID");
      manifest={sourceHash:digest,words,...(key==="VERIFY"?{verified:true}:{})};
    }
    const {rows:[checkpoint]}=await db.query<{id:string}>(`
      INSERT INTO checkpoints(user_id,task_id,step_id,plan_version_id,fence,checkpoint_no,manifest_ref)
      VALUES($1,$2,$3,$4,$5,1,$6) RETURNING id
    `,[userId,taskId,stepId,planId,stepFence,JSON.stringify(manifest)]);
    if(!checkpoint)throw Error("CHECKPOINT_MISSING");
    await db.query("UPDATE steps SET status='DONE',checkpoint_ref=$3,output_ref=$3,lease_owner=NULL,lease_until=NULL,version=version+1 WHERE user_id=$1 AND id=$2",[userId,stepId,checkpoint.id]);
    const next=key==="VERIFY"?"COMPLETED":"QUEUED";
    if(!canTransition("RUNNING",next,{authorized:true,reason:"committed checkpoint",checkpointCommitted:true,criteriaVerified:manifest.verified===true}))throw Error("TRANSITION_DENIED");
    await db.query(`
      UPDATE tasks SET status=$3::varchar,lease_owner=NULL,lease_until=NULL,version=version+1,updated_at=clock_timestamp(),
        result_ref=CASE WHEN $3::varchar='COMPLETED' THEN $4::text ELSE result_ref END,
        result_version=CASE WHEN $3::varchar='COMPLETED' THEN 1 ELSE result_version END
      WHERE user_id=$1 AND id=$2
    `,[userId,taskId,next,checkpoint.id]);
    await audit(db,userId,taskId,"INTERNAL_STEP_COMMITTED",{step:key,checkpointId:checkpoint.id,fence});
    return {kind:next,checkpointId:checkpoint.id} as const;
  });
}

type MissionState="QUEUED"|"RUNNING"|"PAUSED"|"BLOCKED"|"COMPLETED"|"CANCELLED";
type MissionAction="PAUSE"|"RESUME"|"CANCEL";

/** Discovery view is deliberately bounded and excludes source or result data. */
export async function listInternalMissions(pool:AuthPool,ownerId:string){
  const {rows}=await pool.query<{id:string;createdAt:Date}>(`
    SELECT t.id,t.created_at AS "createdAt" FROM tasks t JOIN users u ON u.id=t.user_id AND u.status='ACTIVE'
    WHERE t.user_id=$1 AND t.kind='MISSION' AND t.authorized_scope->>'kind'=$2
    ORDER BY t.created_at DESC,t.id DESC LIMIT 12
  `,[ownerId,kind]);
  return rows;
}

/** Private fixture progress only; use the authenticated owner identity, never a body-supplied ID. */
export async function readInternalMission(pool:AuthPool,ownerId:string,taskId:string){
  const {rows}=await pool.query<{status:MissionState;version:number;result_ref:string|null;result_version:number|null;reason_code:string|null;
    step_key:Key|null;checkpoint_id:string|null;manifest_ref:string|null;committed_at:Date|null}>(`
    SELECT t.status,t.version,t.result_ref,t.result_version,t.reason_code,s.step_key,s.checkpoint_id,s.manifest_ref,s.committed_at
    FROM tasks t LEFT JOIN LATERAL (
      SELECT s.step_key,c.id AS checkpoint_id,c.manifest_ref,c.created_at AS committed_at
      FROM plan_versions p JOIN steps s ON s.user_id=p.user_id AND s.task_id=p.task_id AND s.plan_version_id=p.id
      JOIN checkpoints c ON c.user_id=s.user_id AND c.task_id=s.task_id AND c.plan_version_id=s.plan_version_id AND c.step_id=s.id
        AND c.id::text=s.checkpoint_ref AND c.id::text=s.output_ref AND c.fence=s.fence AND c.checkpoint_no=1
      WHERE p.user_id=t.user_id AND p.task_id=t.id AND p.version_no=t.active_plan_version
        AND s.status='DONE' AND s.step_key IN ('READ','TRANSFORM','VERIFY')
    ) s ON true
    WHERE t.user_id=$1 AND t.id=$2 AND t.kind='MISSION' AND t.authorized_scope->>'kind'=$3
      AND EXISTS(SELECT 1 FROM users u WHERE u.id=t.user_id AND u.status='ACTIVE')
  `,[ownerId,taskId,kind]);
  const task=rows[0];
  if(!task)return null;
  const completed:Key[]=[],timeline:{step:Key;committedAt:string}[]=[];let sourceHash:string|undefined,words:number|undefined,proof=false;
  for(const key of keys){
    const checkpoint=rows.find(row=>row.step_key===key);
    if(!checkpoint?.manifest_ref||!checkpoint.committed_at||!Number.isFinite(checkpoint.committed_at.getTime()))break;
    let parsed:unknown;
    try{parsed=JSON.parse(checkpoint.manifest_ref);}catch{break;}
    if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))break;
    const manifest=parsed as Partial<Manifest>;
    if(typeof manifest.sourceHash!=="string"||!/^[a-f0-9]{64}$/.test(manifest.sourceHash))break;
    if(key==="READ")sourceHash=manifest.sourceHash;
    else if(manifest.sourceHash!==sourceHash||typeof manifest.words!=="number"||!Number.isSafeInteger(manifest.words)||manifest.words<0)break;
    else if(key==="TRANSFORM")words=manifest.words;
    else if(manifest.words!==words||manifest.verified!==true)break;
    if(key==="VERIFY")proof=checkpoint.checkpoint_id===task.result_ref;
    completed.push(key);
    timeline.push({step:key,committedAt:checkpoint.committed_at.toISOString()});
  }
  const verified=task.status==="COMPLETED"&&task.result_version===1&&proof;
  const guidance=task.status==="COMPLETED"&&!verified?"REVIEW_PROOF":
    task.status==="BLOCKED"&&task.reason_code==="MISSION_SOURCE_CHANGED"?"READMIT_FROM_CURRENT_SOURCE":
    task.status==="BLOCKED"?"REVIEW_PROOF":null;
  return {status:task.status,version:task.version,completed,timeline,verified,guidance};
}

/** Only the DB-only proof supports immediate revocation: its task lock serializes
 * checkpoint commits against control. Never apply these semantics to external effects. */
export async function controlInternalMission(pool:AuthPool,input:{ownerId:string;taskId:string;expectedVersion:number;action:MissionAction}){
  const {ownerId,taskId,expectedVersion,action}=input;
  if(!Number.isSafeInteger(expectedVersion)||expectedVersion<1||!["PAUSE","RESUME","CANCEL"].includes(action))throw Error("INVALID_MISSION_CONTROL");
  return tx(pool,async db=>{
    if(!await lockActiveOwner(db,ownerId))return {kind:"NOT_FOUND"} as const;
    const {rows:[task]}=await db.query<{status:MissionState;version:number;lease_owner:string|null}>(`
      SELECT status,version,lease_owner FROM tasks WHERE user_id=$1 AND id=$2
      AND kind='MISSION' AND authorized_scope->>'kind'=$3 FOR UPDATE
    `,[ownerId,taskId,kind]);
    if(!task)return {kind:"NOT_FOUND"} as const;
    if(task.version!==expectedVersion)return {kind:"STALE"} as const;
    const target=action==="PAUSE"?"PAUSED":action==="RESUME"?"QUEUED":"CANCELLED";
    if(task.status===target&&action!=="RESUME")return {kind:"UNCHANGED",version:task.version} as const;
    const allowed=action==="RESUME"?task.status==="PAUSED":
      action==="PAUSE"?task.status==="QUEUED"||task.status==="RUNNING":
      ["QUEUED","RUNNING","PAUSED"].includes(task.status);
    if(!allowed||!canTransition(task.status,target,{authorized:true,reason:"owner fixture control",conditionResolved:true,cancellationConfirmed:true}))
      return {kind:"INVALID_STATE"} as const;
    if((task.status==="RUNNING"&&!/^fixture-[a-z0-9-]{1,64}$/.test(task.lease_owner??""))||
      (await db.query("SELECT 1 FROM operations WHERE user_id=$1 AND task_id=$2 LIMIT 1",[ownerId,taskId])).rows.length)
      return {kind:"UNSAFE_EFFECT"} as const;
    if(action!=="RESUME")await db.query(`
      UPDATE steps SET status=$3::varchar,lease_owner=NULL,lease_until=NULL,fence=fence+1,version=version+1,updated_at=clock_timestamp()
      WHERE user_id=$1 AND task_id=$2 AND (status='RUNNING' OR ($3::varchar='CANCELLED' AND status='READY'))
    `,[ownerId,taskId,action==="CANCEL"?"CANCELLED":"READY"]);
    const {rows:[updated]}=await db.query<{version:number}>(`
      UPDATE tasks SET status=$3::varchar,lease_owner=NULL,lease_until=NULL,fence=fence+1,version=version+1,
      updated_at=clock_timestamp(),pause_requested_at=CASE WHEN $3::varchar='PAUSED' THEN clock_timestamp() ELSE NULL END,
      cancel_requested_at=CASE WHEN $3::varchar='CANCELLED' THEN clock_timestamp() ELSE NULL END
      WHERE user_id=$1 AND id=$2 RETURNING version
    `,[ownerId,taskId,target]);
    if(!updated)throw Error("MISSION_UPDATE_MISSING");
    await db.query(`INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1::uuid,'OWNER',($1::uuid)::text,'INTERNAL_MISSION_CONTROL','TASK',$2,$3::jsonb,clock_timestamp())`,
    [ownerId,taskId,JSON.stringify({action,status:target,version:updated.version})]);
    return {kind:"UPDATED",status:target,version:updated.version} as const;
  });
}
