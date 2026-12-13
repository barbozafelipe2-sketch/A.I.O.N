import type {AuthPool} from "../auth/identity.js";
import {dailyBucketKey,monthlyBucketKey,type BudgetLimits} from "./ledger.js";

/** One read-only statement gives a consistent snapshot of the real ledger.
 * Do not create buckets, toggle dispatch or contact a paid provider. */
export async function readPostgresBudget(pool:AuthPool,userId:string,limits:BudgetLimits,now=Date.now()){
  const {rows:[row]}=await pool.query<{dispatch_enabled:boolean;control_epoch:number;daily_limit:string;daily_reserved:string;daily_spent:string;monthly_limit:string;monthly_reserved:string;monthly_spent:string}>(`
    SELECT c.dispatch_enabled,c.control_epoch,
      COALESCE(LEAST(d.limit_microusd,$4::bigint),$4::bigint)::text AS daily_limit,
      COALESCE(d.reserved_microusd,0)::text AS daily_reserved,COALESCE(d.spent_microusd,0)::text AS daily_spent,
      COALESCE(LEAST(m.limit_microusd,$5::bigint),$5::bigint)::text AS monthly_limit,
      COALESCE(m.reserved_microusd,0)::text AS monthly_reserved,COALESCE(m.spent_microusd,0)::text AS monthly_spent
    FROM system_controls c
    JOIN users u ON u.id=c.user_id AND u.status='ACTIVE'
    LEFT JOIN budget_buckets d ON d.user_id=c.user_id AND d.scope='DAILY' AND d.bucket_key=$2
    LEFT JOIN budget_buckets m ON m.user_id=c.user_id AND m.scope='MONTHLY' AND m.bucket_key=$3
    WHERE c.user_id=$1
  `,[userId,dailyBucketKey(now),monthlyBucketKey(now),limits.dailyLimitMicrousd,limits.monthlyLimitMicrousd]);
  if(!row)throw Error("BUDGET_CONTROL_MISSING");
  const bucket=(scope:"DAILY"|"MONTHLY",bucketKey:string,limit:string,reserved:string,spent:string)=>{
    const [limitMicrousd,reservedMicrousd,spentMicrousd]=[limit,reserved,spent].map(Number) as [number,number,number];
    if(![limitMicrousd,reservedMicrousd,spentMicrousd].every(Number.isSafeInteger))throw Error("BUDGET_SNAPSHOT_OVERFLOW");
    const remainingMicrousd=limitMicrousd-reservedMicrousd-spentMicrousd;
    if(!Number.isSafeInteger(remainingMicrousd))throw Error("BUDGET_SNAPSHOT_OVERFLOW");
    return {scope,bucketKey,limitMicrousd,reservedMicrousd,spentMicrousd,remainingMicrousd};
  };
  return {dispatchEnabled:row.dispatch_enabled,controlEpoch:row.control_epoch,buckets:[
    bucket("DAILY",dailyBucketKey(now),row.daily_limit,row.daily_reserved,row.daily_spent),
    bucket("MONTHLY",monthlyBucketKey(now),row.monthly_limit,row.monthly_reserved,row.monthly_spent)
  ]};
}
