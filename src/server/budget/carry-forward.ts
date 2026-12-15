import type {AuthSql} from "../auth/postgres.js";
/** Trusted SQL fragment: count each pending reservation once, unless its
 * immutable intent binds it to this exact owner's period bucket.
 * Missing/invalid legacy evidence is counted conservatively. */
export const carryForwardSql=`
  SELECT COALESCE(sum(r.amount_microusd),0)::text AS amount
  FROM budget_reservations r
  WHERE r.user_id=$1 AND r.status IN ('HELD','UNCERTAIN')
    AND NOT EXISTS(
      SELECT 1 FROM budget_buckets b JOIN audit_events e ON e.user_id=b.user_id
        AND e.event_type='BUDGET_INTENT' AND e.resource_id=r.id::text
      WHERE b.user_id=r.user_id AND b.scope=$2 AND b.bucket_key=$3
        AND jsonb_typeof(e.safe_metadata->'bucketIds')='array'
        AND (e.safe_metadata->'bucketIds') ? b.id::text
    )
`;
export async function carryForwardHeld(db:AuthSql,userId:string,scope:"DAILY"|"MONTHLY",key:string){
  const {rows:[r]}=await db.query<{amount:string}>(carryForwardSql,[userId,scope,key]);
  const n=r?Number(r.amount):NaN;
  if(!Number.isSafeInteger(n)||n<0)throw Error("BUDGET_CARRY_FORWARD_INTEGRITY");
  return n;
}
