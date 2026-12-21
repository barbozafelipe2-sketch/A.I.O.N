import {productionFeature} from "../config/production-feature.js";
import type { AuthClient, AuthPool } from "../auth/identity.js";
import { GOOGLE_ISSUER } from "../auth/oidc.js";
import { appendConversationEvent } from "../chat/events.js";
import { planDailyBriefing } from "./daily-briefing.js";

const channel = "CHAT";
const prefix = "DAILY_BRIEFING:";

export function dailyBriefingEnabled(env:Record<string,string|undefined>=process.env){
  return productionFeature(env,"AION_DAILY_BRIEFING_ENABLED");
}

async function transaction<T>(pool: AuthPool, run: (db: AuthClient) => Promise<T>): Promise<T> {
  const db=await pool.connect();
  try {
    await db.query("BEGIN");
    const result=await run(db);
    await db.query("COMMIT");
    return result;
  } catch(error) {
    await db.query("ROLLBACK").catch(()=>undefined);
    throw error;
  } finally {
    db.release();
  }
}

// Call only with the owner from the validated session. Preserve all unrelated
// preferences, and recheck ACTIVE in the same transaction as the write.
export async function setDailyBriefingPreference(pool:AuthPool,userId:string,enabled:boolean){
  return transaction(pool,async db=>{
    const {rows:[owner]}=await db.query<{display_name:string}>(
      "SELECT display_name FROM users WHERE id=$1 AND status='ACTIVE' FOR UPDATE",[userId],
    );
    if(!owner)return false;
    await db.query(`
      INSERT INTO user_settings(user_id,preferred_name,timezone,locale,notification_preferences)
      VALUES ($1,$2,'America/New_York','pt-BR',jsonb_build_object('dailyBriefing',$3::boolean))
      ON CONFLICT (user_id) DO UPDATE SET
        notification_preferences=(CASE WHEN jsonb_typeof(user_settings.notification_preferences)='object'
          THEN user_settings.notification_preferences ELSE '{}'::jsonb END)
          || jsonb_build_object('dailyBriefing',$3::boolean),
        version=user_settings.version+1,updated_at=now()
    `,[userId,owner.display_name,enabled]);
    return true;
  });
}

export async function readDailyBriefingPreference(pool:AuthPool,userId:string):Promise<boolean> {
  const {rows:[r]}=await pool.query<{enabled:boolean}>(`
    SELECT COALESCE(s.notification_preferences->'dailyBriefing'='true'::jsonb,false) AS enabled
    FROM users u LEFT JOIN user_settings s ON s.user_id=u.id
    WHERE u.id=$1 AND u.status='ACTIVE'
  `,[userId]);
  return r?.enabled===true;
}

type Outcome =
  | { status:"NOT_ELIGIBLE" | "NOT_DUE" | "ALREADY_RECORDED" }
  | { status:"DELIVERED"; messageId:string };

/** Internal writer, not an HTTP action. The database locks the active owner,
 * preference and kill switch before recording a zero-model system message.
 * The authenticated history and in-app notification are the destinations.
 * A generic external push remains a separate per-device opt-in. */
export async function deliverDailyBriefing(pool:AuthPool,ownerGoogleSub:string,nowMs:number):Promise<Outcome>{
  if(!ownerGoogleSub.trim())return {status:"NOT_ELIGIBLE"};
  // Exclude other times before taking database locks. The always-true flag
  // here is for calendar projection only, never delivery authorization.
  const window=planDailyBriefing({ownerId:"calendar-only",nowMs,optedIn:true,maxLatenessMinutes:30,
    alreadyRecordedKeys:[],counts:{calendarUpcoming:null,priorityOpen:null,pendingApprovals:null}});
  if(window.status!=="PREPARED")return {status:"NOT_DUE"};
  return transaction(pool,async db=>{
    const {rows:[owner]}=await db.query<{id:string}>(`
      SELECT u.id FROM users u
      JOIN user_settings s ON s.user_id=u.id
      JOIN system_controls k ON k.user_id=u.id
      WHERE u.google_issuer=$1 AND u.google_sub=$2 AND u.status='ACTIVE'
        AND s.notification_preferences->'dailyBriefing'='true'::jsonb
        AND k.dispatch_enabled=true
      FOR UPDATE OF u,s,k
    `,[GOOGLE_ISSUER,ownerGoogleSub]);
    if(!owner)return {status:"NOT_ELIGIBLE"};
    const plan=planDailyBriefing({ownerId:owner.id,nowMs,optedIn:true,maxLatenessMinutes:30,
      alreadyRecordedKeys:[],counts:{calendarUpcoming:null,priorityOpen:null,pendingApprovals:null}});
    if(plan.status!=="PREPARED")return {status:"NOT_DUE"};
    const eventKey=prefix+plan.dedupeKey;
    const previous=await db.query("SELECT id FROM delivery_receipts WHERE user_id=$1 AND channel=$2 AND event_key=$3",
      [owner.id,channel,eventKey]);
    if(previous.rows.length>0)return {status:"ALREADY_RECORDED"};
    const {rows:[conversation]}=await db.query<{id:string}>(
      "SELECT id FROM conversations WHERE user_id=$1 AND kind='MAIN' FOR UPDATE",[owner.id]);
    if(!conversation)return {status:"NOT_ELIGIBLE"};

    const {rows:[counts]}=await db.query<{pending_approvals:number;open_missions:number}>(`
      SELECT (SELECT count(*)::int FROM approvals WHERE user_id=$1 AND status='PENDING' AND expires_at>to_timestamp($2::double precision/1000)) AS pending_approvals,
        (SELECT count(*)::int FROM tasks WHERE user_id=$1 AND kind='MISSION'
          AND status NOT IN ('COMPLETED','FAILED','CANCELLED')) AS open_missions
    `,[owner.id,nowMs]);
    if(!counts)throw Error("DAILY_BRIEFING_COUNTS_MISSING");
    const messageText=[
      "Briefing diário • "+plan.date+" (Nova York)",
      "Missões em aberto: "+counts.open_missions,
      "Aprovações pendentes: "+counts.pending_approvals,
      "Agenda: não consultada.",
    ].join("\n");
    const {rows:[message]}=await db.query<{id:string}>(`
      INSERT INTO messages (user_id,conversation_id,role,content_text,status,seq)
      SELECT $1,$2,'SYSTEM_EVENT',$3,'COMPLETE',COALESCE(MAX(seq),0)+1
      FROM messages WHERE user_id=$1 AND conversation_id=$2
      RETURNING id
    `,[owner.id,conversation.id,messageText]);
    if(!message)throw Error("DAILY_BRIEFING_MESSAGE_MISSING");
    await appendConversationEvent(db,{userId:owner.id,conversationId:conversation.id,
      entityId:message.id,entityVersion:1,eventType:"MESSAGE_COMPLETED"});
    await db.query(`
      INSERT INTO delivery_receipts(user_id,channel,event_key,resource_id,status)
      VALUES ($1,$2,$3,$4,'DELIVERED')
    `,[owner.id,channel,eventKey,message.id]);
    await db.query(`INSERT INTO notifications(user_id,kind,dedupe_key,title,body,critical)
      VALUES($1,'BRIEFING',$2,$3,$4,false)
      ON CONFLICT(user_id,dedupe_key) DO NOTHING`,[owner.id,eventKey,"Briefing diário",messageText]);
    return {status:"DELIVERED",messageId:message.id};
  });
}
