import type {AuthPool} from "../auth/identity.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";
import {claimDue} from "./claim-due.js";

// Rotate the starting row every 15 minutes. Invalid or locked candidates
// cannot permanently occupy the entire first batch. Recheck inside claimDue.
export async function sweepDue(pool:AuthPool,ownerSub:string){
  if(!ownerSub.trim()) throw Error("OWNER_REQUIRED");
  const {rows}=await pool.query<{user_id:string;id:string}>(`
    WITH due AS (
      SELECT r.user_id,r.id,row_number() OVER (ORDER BY r.next_due_at,r.id)-1 AS pos,
        count(*) OVER () AS total
      FROM routines r JOIN users u ON u.id=r.user_id
      JOIN system_controls c ON c.user_id=r.user_id AND c.dispatch_enabled
      WHERE u.google_issuer=$1 AND u.google_sub=$2 AND u.status='ACTIVE'
        AND r.enabled AND r.next_due_at<=statement_timestamp()
    )
    SELECT user_id,id FROM due
    ORDER BY (pos+total-(floor(extract(epoch FROM statement_timestamp())/900)::bigint % total)) % total
    LIMIT 8`,[GOOGLE_ISSUER,ownerSub]);
  const counts={checked:0,queued:0,failed:0};
  for(const row of rows){
    counts.checked++;
    try {counts.queued+=(await claimDue(pool,row.user_id,row.id)).length;}
    catch {counts.failed++;}
  }
  return counts;
}
