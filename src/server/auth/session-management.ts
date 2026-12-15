import type {AuthClient,AuthPool} from "./identity.js";
import {REAUTH_WINDOW_MS,SESSION_IDLE_TTL_MS,type SessionRecord} from "./session.js";

/** Recheck the exact session inside sensitive SQL transactions. The signed
 * Google authentication time is persisted by the candidate login flow.
 * Acquire the session share lock, not a user-row write lock. */
export async function assertRecentDurableSession(db:AuthClient,userId:string,session:SessionRecord){
  if(session.userId!==userId)throw Error("REAUTH_REQUIRED");
  const {rows:[active]}=await db.query(`
    SELECT s.id FROM sessions s JOIN users u ON u.id=s.user_id AND u.status='ACTIVE'
    WHERE s.user_id=$1 AND s.id=$2 AND s.token_hash=$3 AND s.revoked_at IS NULL
      AND s.expires_at>clock_timestamp()
      AND s.last_seen_at>clock_timestamp()-($4::bigint*interval '1 millisecond')
      AND s.reauthenticated_at<=clock_timestamp()
      AND s.reauthenticated_at>clock_timestamp()-($5::bigint*interval '1 millisecond')
    FOR SHARE OF s
  `,[userId,session.id,session.tokenHash,SESSION_IDLE_TTL_MS,REAUTH_WINDOW_MS]);
  if(!active)throw Error("REAUTH_REQUIRED");
}

type Row={id:string;created_at:Date;last_seen_at:Date;expires_at:Date};
export async function listActiveSessions(pool:AuthPool,session:SessionRecord){
  const {rows}=await pool.query<Row>(`
    SELECT id,created_at,last_seen_at,expires_at FROM sessions
    WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()
      AND last_seen_at>clock_timestamp()-($2::bigint*interval '1 millisecond')
    ORDER BY (id=$3) DESC,last_seen_at DESC,id LIMIT 101
  `,[session.userId,SESSION_IDLE_TTL_MS,session.id]);
  return {sessions:rows.slice(0,100).map(r=>({id:r.id,current:r.id===session.id,
    createdAt:r.created_at.toISOString(),lastSeenAt:r.last_seen_at.toISOString(),expiresAt:r.expires_at.toISOString()})),
    hasMore:rows.length>100};
}
/** Explicit remote logout of exactly one other browser session. No token
 * hashes or identity attributes are returned or written to the audit log. */
export async function revokeOtherSession(pool:AuthPool,session:SessionRecord,targetId:string){
  if(targetId===session.id)throw Error("USE_CURRENT_LOGOUT");
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    // Same owner control lock as sensitive financial writes.
    const {rows:[control]}=await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[session.userId]);
    if(!control)throw Error("SESSION_CONTROL_MISSING");
    await assertRecentDurableSession(db,session.userId,session);
    const {rows:[target]}=await db.query<{revoked_at:Date|null}>(
      "SELECT revoked_at FROM sessions WHERE user_id=$1 AND id=$2 FOR UPDATE",[session.userId,targetId]);
    if(!target)throw Error("SESSION_NOT_FOUND");
    if(!target.revoked_at){
      await db.query("UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND id=$2 AND revoked_at IS NULL",[session.userId,targetId]);
      await db.query(`
        INSERT INTO audit_events(user_id,actor_type,actor_id,event_type,resource_type,resource_id,safe_metadata,occurred_at)
        VALUES($1::uuid,'OWNER',$1::text,'OTHER_SESSION_REVOKED','SESSION',$2,'{}'::jsonb,clock_timestamp())
      `,[session.userId,targetId]);
    }
    await db.query("COMMIT");
    return {revoked:true,alreadyRevoked:target.revoked_at!==null};
  }catch(error){await db.query("ROLLBACK").catch(()=>undefined);throw error;}finally{db.release();}
}
