import type { AuthClient, AuthPool } from "../auth/identity.js";
import type { AuthSql } from "../auth/postgres.js";
import type { SessionRecord } from "../auth/session.js";
import {assertRecentDurableSession} from "../auth/session-management.js";

type State = { mission_id:string; policy_id:string|null; policy_version:number|null;
  policy_limit:string|null; bucket_limit:string|null; spent:string; reserved:string;
  status:string; now:Date };
function money(value:string|number):number{
  const n=Number(value);
  if(!Number.isSafeInteger(n)||n<0)throw Error("MISSION_BUDGET_INTEGRITY");
  return n;
}
async function state(db:AuthSql,userId:string,missionId:string){
  const {rows:[row]}=await db.query<State>(`
    WITH stamp AS (SELECT clock_timestamp() AS now)
    SELECT t.id AS mission_id,t.status,p.id AS policy_id,p.version AS policy_version,
      p.limit_microusd::text AS policy_limit,b.limit_microusd::text AS bucket_limit,
      COALESCE(b.spent_microusd,0)::text AS spent,
      COALESCE(b.reserved_microusd,0)::text AS reserved,stamp.now
    FROM tasks t CROSS JOIN stamp
    LEFT JOIN LATERAL (
      SELECT id,version,limit_microusd FROM budget_limits
      WHERE user_id=t.user_id AND scope='MISSION' AND scope_ref=t.id::text
        AND period_key IS NULL AND effective_from<=stamp.now
      ORDER BY effective_from DESC,version DESC,id DESC LIMIT 1
    ) p ON true
    LEFT JOIN budget_buckets b ON b.user_id=t.user_id AND b.scope='MISSION' AND b.bucket_key=t.id::text
    WHERE t.user_id=$1 AND t.id=$2 AND t.kind='MISSION' AND t.root_task_id IS NULL
  `,[userId,missionId]);
  if(!row)throw Error("MISSION_NOT_FOUND");
  return row;
}
function project(row:State,defaultLimit:number){
  const configured=money(defaultLimit);
  const limit=Math.min(configured,
    row.policy_limit===null?configured:money(row.policy_limit),
    row.bucket_limit===null?configured:money(row.bucket_limit));
  const spent=money(row.spent),reserved=money(row.reserved);
  const committed=spent+reserved;
  if(!Number.isSafeInteger(committed))throw Error("MISSION_BUDGET_INTEGRITY");
  const version=row.policy_version??0;
  if(!Number.isSafeInteger(version)||version<0)throw Error("MISSION_BUDGET_INTEGRITY");
  return {missionId:row.mission_id,policyId:row.policy_id,version,
    limitMicrousd:limit,spentMicrousd:spent,reservedMicrousd:reserved,
    remainingMicrousd:limit-committed,configuredCeilingMicrousd:configured,
    status:row.status,canLower:!["COMPLETED","CANCELLED","FAILED"].includes(row.status),
    canIncrease:limit<configured&&!["COMPLETED","CANCELLED","FAILED"].includes(row.status)};
}
export async function readMissionBudget(pool:AuthPool,userId:string,missionId:string,defaultLimit:number){
  return project(await state(pool,userId,missionId),defaultLimit);
}
/** An owner can lift a previously reduced mission limit within the configured
 * ceiling. This changes only the mission's policy and bucket limit. Neither
 * approved provider limits nor daily/monthly budget and holds are touched. */
export async function changeMissionBudget(pool:AuthPool,input:{
  userId:string; missionId:string; session:SessionRecord; expectedVersion:number;
  limitMicrousd:number; defaultLimit:number;
  increaseConsent?:{approved:true;previousLimitMicrousd:number};
}){
  const {userId,missionId,session}=input;
  if(session.userId!==userId)throw Error("REAUTH_REQUIRED");
  const limit=money(input.limitMicrousd);
  const db:AuthClient=await pool.connect();
  try{
    await db.query("BEGIN");
    const {rows:[control]}=await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[userId]);
    if(!control)throw Error("MISSION_BUDGET_INTEGRITY");
    await assertRecentDurableSession(db,userId,session);
    const {rows:[root]}=await db.query(
      "SELECT id FROM tasks WHERE user_id=$1 AND id=$2 AND kind='MISSION' AND root_task_id IS NULL FOR UPDATE",[userId,missionId]);
    if(!root)throw Error("MISSION_NOT_FOUND");
    const row=await state(db,userId,missionId);
    const prior=project(row,input.defaultLimit);
    if(prior.version!==input.expectedVersion)throw Error("MISSION_BUDGET_VERSION_CHANGED");
    if(!prior.canLower)throw Error("MISSION_BUDGET_CLOSED");
    const increasing=limit>prior.limitMicrousd;
    if(limit>prior.configuredCeilingMicrousd)throw Error("MISSION_BUDGET_INCREASE_FORBIDDEN");
    if(increasing&&(!input.increaseConsent||input.increaseConsent.approved!==true||
      input.increaseConsent.previousLimitMicrousd!==prior.limitMicrousd))
      throw Error("MISSION_BUDGET_INCREASE_NOT_APPROVED");
    if(limit<prior.spentMicrousd+prior.reservedMicrousd)throw Error("MISSION_BUDGET_COMMITTED");
    if(limit===prior.limitMicrousd&&row.policy_id!==null){
      await db.query("COMMIT");
      return prior;
    }
    if(prior.version>=2147483647)throw Error("MISSION_BUDGET_INTEGRITY");
    const {rows:[created]}=await db.query<{id:string}>(
      "INSERT INTO budget_limits(user_id,scope,scope_ref,period_key,limit_microusd,effective_from,version) VALUES($1,'MISSION',$2,NULL,$3,$4,$5) RETURNING id",
      [userId,missionId,limit,row.now,prior.version+1]);
    if(!created)throw Error("MISSION_BUDGET_INTEGRITY");
    await db.query("UPDATE budget_buckets SET limit_microusd=$3,version=version+1 WHERE user_id=$1 AND scope='MISSION' AND bucket_key=$2",[userId,missionId,limit]);
    await db.query(`
      INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,safe_metadata,occurred_at)
      VALUES($1::uuid,'OWNER',$1::text,$3,'TASK',$2,$4::jsonb,clock_timestamp())
    `,[userId,missionId,increasing?"MISSION_BUDGET_INCREASED":"MISSION_BUDGET_LOWERED",
      JSON.stringify({from:prior.limitMicrousd,to:limit,version:prior.version+1,policyId:created.id})]);
    const result=project(await state(db,userId,missionId),input.defaultLimit);
    if(result.policyId!==created.id||result.limitMicrousd!==limit)throw Error("MISSION_BUDGET_INTEGRITY");
    await db.query("COMMIT");
    return result;
  }catch(error){
    await db.query("ROLLBACK").catch(()=>undefined);
    throw error;
  }finally{db.release();}
}
