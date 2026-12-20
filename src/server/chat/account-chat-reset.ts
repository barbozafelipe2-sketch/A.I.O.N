import type {AuthPool} from "../auth/identity.js";
const event="ACCOUNT_CHAT_RESET";
/** Query fragments are built only from trusted aliases; values never enter SQL text. */
export function accountResetCutoffSql(user:"c.user_id"|"t.user_id"|"m.user_id"|"$1", conversation:"c.id"|"t.conversation_id"|"m.conversation_id"|"$2"){
  return `COALESCE((SELECT max((ar.safe_metadata->>'through')::int) FROM audit_events ar
    WHERE ar.user_id=${user} AND ar.resource_id=CAST(${conversation} AS text)
      AND ar.event_type='${event}' AND ar.resource_type='CONVERSATION'),0)`;
}
export function accountMessageAfterResetSql(){
  const cutoff=accountResetCutoffSql("m.user_id","m.conversation_id");
  return `(m.project_id IS NOT NULL OR (m.seq>${cutoff} AND NOT EXISTS(
    SELECT 1 FROM messages old WHERE old.user_id=m.user_id AND old.conversation_id=m.conversation_id
      AND old.project_id IS NULL AND old.id=m.reply_to_id AND old.seq<=${cutoff})))`;
}
export async function readAccountChatReset(db:Pick<AuthPool,"query">,userId:string,conversationId:string){
  const {rows:[row]}=await db.query<{through:number}>(`SELECT ${accountResetCutoffSql("$1","$2")} AS through`,[userId,conversationId]);
  return row?.through??0;
}
/** Owner archives only accepted account chat history. No external call, no
 * deletion and no changes to old execution locks, operations or reservations. */
export async function resetAccountChat(pool:AuthPool,userId:string){
  const db=await pool.connect();
  try{
    await db.query("BEGIN");
    // Same ordering as claim/stop; the conversation row serializes reset with admission.
    await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[userId]);
    const {rows:[c]}=await db.query<{id:string}>("SELECT id FROM conversations WHERE user_id=$1 AND kind='MAIN' FOR UPDATE",[userId]);
    let through=0,archived=false;
    if(c){
      const current=await readAccountChatReset(db,userId,c.id);
      const {rows:[m]}=await db.query<{through:number}>(`SELECT COALESCE(max(seq),0) AS through
        FROM messages WHERE user_id=$1 AND conversation_id=$2 AND project_id IS NULL`,[userId,c.id]);
      through=Math.max(current,m?.through??0);
      if(through>current){
        await db.query(`INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
          VALUES($1,'USER',$2,'CONVERSATION',$3,$4::jsonb,clock_timestamp())`,[userId,event,c.id,JSON.stringify({through})]);
        archived=true;
      }
    }
    await db.query("COMMIT");
    return {through,archived};
  }catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
