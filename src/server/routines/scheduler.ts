import type {AuthPool} from "../auth/identity.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";
import {claimDue} from "./claim-due.js";
import {claimLocalCondition} from "./claim-local-condition.js";
import {claimConditionResult,finishConditionResult} from "./vigia.js";

// Rotate the starting row every 15 minutes. Invalid or locked candidates
// cannot permanently occupy the entire first batch. Recheck inside claimDue.
export async function sweepDue(pool:AuthPool,ownerSub:string,options:Readonly<{allowCoalescing?:true;canStart?:()=>boolean}>={}){
  if(!ownerSub.trim()) throw Error("OWNER_REQUIRED");
  if(options.canStart&&!options.canStart())return {checked:0,queued:0,failed:0};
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
    if(options.canStart&&!options.canStart())break;
    counts.checked++;
    try {counts.queued+=(await claimDue(pool,row.user_id,row.id,options)).length;}
    catch {counts.failed++;}
  }
  return counts;
}

// Only the internal tick may opt into this bounded local proof. Selection
// favors currently approved rows, but claimLocalCondition reauthorizes under lock.
export async function sweepLocalConditions(pool:AuthPool,ownerSub:string,canStart:()=>boolean=()=>true){
  if(!ownerSub.trim()) throw Error("OWNER_REQUIRED");
  if(!canStart())return {checked:0,queued:0,completed:0,failed:0};
  const {rows}=await pool.query<{user_id:string;id:string}>(`
    WITH candidates AS (
      SELECT r.user_id,r.id,row_number() OVER (ORDER BY r.id)-1 AS pos,
        count(*) OVER () AS total
      FROM routines r JOIN users u ON u.id=r.user_id
      JOIN system_controls c ON c.user_id=u.id AND c.dispatch_enabled
      JOIN routine_versions v ON v.user_id=r.user_id AND v.routine_id=r.id
        AND v.version_no=r.schedule_version AND v.spec=r.spec AND v.scope_snapshot=r.scope
      JOIN approvals a ON a.id=v.approval_ref AND a.user_id=u.id AND a.status='APPROVED'
        AND a.action='ROUTINE_ACTIVATE' AND a.resource=v.id::text AND a.params_hash=v.spec_hash
        AND a.approved_at<=statement_timestamp() AND a.expires_at>statement_timestamp()
        AND a.consumed_at IS NULL AND a.max_cost_microusd=0 AND a.consumed_cost_microusd=0
        AND a.consumed_dispatches<a.max_dispatches
      WHERE u.google_issuer=$1 AND u.google_sub=$2 AND u.status='ACTIVE'
        AND r.enabled AND r.next_due_at IS NULL AND r.project_id IS NULL
        AND r.budget_microusd=0 AND r.spec->>'kind'='CONDITION'
    )
    SELECT user_id,id FROM candidates
    ORDER BY (pos+total-(floor(extract(epoch FROM statement_timestamp())/900)::bigint % total)) % total
    LIMIT 8`,[GOOGLE_ISSUER,ownerSub]);
  const counts={checked:0,queued:0,completed:0,failed:0};
  for(const row of rows){
    if(!canStart())break;
    counts.checked++;
    try {
      if((await claimLocalCondition(pool,row.user_id,row.id))?.admitted) counts.queued++;
    }catch{counts.failed++;}
  }
  for(let i=0;i<4&&canStart();i++){
    try{
      const claim=await claimConditionResult(pool,ownerSub);
      if(!claim) break;
      if(claim.next==="RUNNING" && (await finishConditionResult(pool,ownerSub,claim))?.next==="COMPLETED")
        counts.completed++;
    }catch{counts.failed++;}
  }
  return counts;
}
