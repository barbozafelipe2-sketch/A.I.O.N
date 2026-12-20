import type {AuthPool} from "../auth/identity.js";
import {dailyBucketKey,monthlyBucketKey,type BudgetLimits} from "./ledger.js";

/** One read-only statement gives a consistent snapshot of the real ledger.
 * Do not create buckets, toggle dispatch or contact a paid provider. */
export async function readPostgresBudget(pool:AuthPool,userId:string,limits:BudgetLimits,now=Date.now()){
  const {rows:[row]}=await pool.query<{dispatch_enabled:boolean;control_epoch:number;daily_limit:string;daily_reserved:string;daily_spent:string;monthly_limit:string;monthly_reserved:string;monthly_spent:string;pending_count:string;pending_held:string;uncertain_count:string;daily_carry:string;monthly_carry:string}>(`
    SELECT c.dispatch_enabled,c.control_epoch,
      COALESCE(LEAST(d.limit_microusd,$4::bigint),$4::bigint)::text AS daily_limit,
      COALESCE(d.reserved_microusd,0)::text AS daily_reserved,COALESCE(d.spent_microusd,0)::text AS daily_spent,
      COALESCE(LEAST(m.limit_microusd,$5::bigint),$5::bigint)::text AS monthly_limit,
      COALESCE(m.reserved_microusd,0)::text AS monthly_reserved,COALESCE(m.spent_microusd,0)::text AS monthly_spent,
      pending.pending_count,pending.pending_held,pending.uncertain_count,pending.daily_carry,pending.monthly_carry
    FROM system_controls c
    JOIN users u ON u.id=c.user_id AND u.status='ACTIVE'
    LEFT JOIN budget_buckets d ON d.user_id=c.user_id AND d.scope='DAILY' AND d.bucket_key=$2
    LEFT JOIN budget_buckets m ON m.user_id=c.user_id AND m.scope='MONTHLY' AND m.bucket_key=$3
    CROSS JOIN LATERAL (
      SELECT count(*)::text AS pending_count,COALESCE(sum(r.amount_microusd),0)::text AS pending_held,
        count(*) FILTER(WHERE r.status='UNCERTAIN')::text AS uncertain_count,
        COALESCE(sum(r.amount_microusd) FILTER(WHERE NOT EXISTS(
          SELECT 1 FROM audit_events e WHERE e.user_id=r.user_id AND e.resource_id=r.id::text
           AND e.event_type='BUDGET_INTENT' AND jsonb_typeof(e.safe_metadata->'bucketIds')='array'
           AND (e.safe_metadata->'bucketIds') ? d.id::text)),0)::text AS daily_carry,
        COALESCE(sum(r.amount_microusd) FILTER(WHERE NOT EXISTS(
          SELECT 1 FROM audit_events e WHERE e.user_id=r.user_id AND e.resource_id=r.id::text
           AND e.event_type='BUDGET_INTENT' AND jsonb_typeof(e.safe_metadata->'bucketIds')='array'
           AND (e.safe_metadata->'bucketIds') ? m.id::text)),0)::text AS monthly_carry
      FROM budget_reservations r WHERE r.user_id=c.user_id AND r.status IN ('HELD','UNCERTAIN')
    ) pending
    WHERE c.user_id=$1
  `,[userId,dailyBucketKey(now),monthlyBucketKey(now),limits.dailyLimitMicrousd,limits.monthlyLimitMicrousd]);
  if(!row)throw Error("BUDGET_CONTROL_MISSING");
  const bucket=(scope:"DAILY"|"MONTHLY",bucketKey:string,limit:string,reserved:string,spent:string,carry:string)=>{
    const [limitMicrousd,reservedMicrousd,spentMicrousd]=[limit,reserved,spent].map(Number) as [number,number,number];
    if(![limitMicrousd,reservedMicrousd,spentMicrousd].every(Number.isSafeInteger))throw Error("BUDGET_SNAPSHOT_OVERFLOW");
    const carryForwardMicrousd=Number(carry);
    if(!Number.isSafeInteger(carryForwardMicrousd)||carryForwardMicrousd<0)throw Error("BUDGET_SNAPSHOT_OVERFLOW");
    const remainingMicrousd=limitMicrousd-reservedMicrousd-spentMicrousd-carryForwardMicrousd;
    if(!Number.isSafeInteger(remainingMicrousd))throw Error("BUDGET_SNAPSHOT_OVERFLOW");
    return {scope,bucketKey,limitMicrousd,reservedMicrousd,spentMicrousd,carryForwardMicrousd,remainingMicrousd};
  };
  const pendingCount=Number(row.pending_count),heldMicrousd=Number(row.pending_held),uncertainCount=Number(row.uncertain_count);
  if(![pendingCount,heldMicrousd,uncertainCount].every(n=>Number.isSafeInteger(n)&&n>=0)||uncertainCount>pendingCount)
    throw Error("BUDGET_SNAPSHOT_OVERFLOW");
  // One reservation contributes once, even though daily, monthly and mission
  // buckets all hold the same money. Old periods remain visible here.
  return {dispatchEnabled:row.dispatch_enabled,controlEpoch:row.control_epoch,enforceLimits:limits.enforceLimits!==false,
    reconciliation:{pendingCount,heldMicrousd,uncertainCount,actualPendingMicrousd:pendingCount===0?0:null},buckets:[
    bucket("DAILY",dailyBucketKey(now),row.daily_limit,row.daily_reserved,row.daily_spent,row.daily_carry),
    bucket("MONTHLY",monthlyBucketKey(now),row.monthly_limit,row.monthly_reserved,row.monthly_spent,row.monthly_carry)
  ]};
}
