import type {AuthPool} from "../auth/identity.js";
import {appendConversationEvent,lockConversation} from "./events.js";

type Scope={userId:string;projectId:string|null;messageId:string;taskId:string};
type StopOutcome={status:string;local:"STOPPED"|"REQUESTED"|"ALREADY_FINISHED";provider:"NOT_CONFIRMED"|"NOT_REQUESTED"};
const cancellable=new Set(["QUEUED","RUNNING","RECONCILING","WAITING_BUDGET","PAUSED"]);
export async function stopChat(pool:AuthPool,{userId,projectId,messageId,taskId}:Scope):Promise<StopOutcome|null>{
  const db=await pool.connect();
  const key=[userId,taskId,projectId,messageId];
  const scopeSql=`FROM tasks t JOIN messages m ON m.user_id=t.user_id AND m.id=t.source_message_id
    AND m.conversation_id=t.conversation_id AND m.project_id IS NOT DISTINCT FROM t.project_id
    JOIN conversations c ON c.user_id=t.user_id AND c.id=t.conversation_id AND c.kind='MAIN'
    WHERE t.user_id=$1 AND t.id=$2 AND t.project_id IS NOT DISTINCT FROM $3::uuid AND t.source_message_id=$4
      AND t.kind='CHAT' AND t.root_task_id IS NULL AND m.role='USER'
      AND (t.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.user_id=t.user_id AND p.id=t.project_id AND p.status='ACTIVE'))`;
  try{
    await db.query("BEGIN");
    const result=await (async ():Promise<StopOutcome|null>=>{
      // Follow the worker's order: control, conversation, task, then read
      // effect evidence. No provider calls, budget writes or brain lock clears.
      const {rows:[scope]}=await db.query<{conversation_id:string}>("SELECT t.conversation_id "+scopeSql,key);
      if(!scope)return null;
      await db.query("SELECT user_id FROM system_controls WHERE user_id=$1 FOR UPDATE",[userId]);
      if(!await lockConversation(db,userId,scope.conversation_id))return null;
      const {rows:[row]}=await db.query<{status:string;cancelled:boolean;leased:boolean;pending:boolean;result_ref:string|null}>(`
        SELECT t.status,t.cancel_requested_at IS NOT NULL AS cancelled,t.lease_owner IS NOT NULL AS leased,t.result_ref,
          EXISTS(SELECT 1 FROM operations o WHERE o.user_id=t.user_id AND o.task_id=t.id AND
            (o.status IN ('DISPATCHING','UNCERTAIN') OR EXISTS(SELECT 1 FROM budget_reservations b
              WHERE b.user_id=o.user_id AND b.operation_id=o.id AND b.status IN ('HELD','UNCERTAIN')))) AS pending
        ${scopeSql} FOR UPDATE OF t`,key);
      if(!row)return null;
      if(!cancellable.has(row.status))return {status:row.status,local:row.status==="CANCELLED"?"STOPPED":"ALREADY_FINISHED",provider:"NOT_REQUESTED"};
      const immediate=!row.leased&&!row.pending&&["QUEUED","WAITING_BUDGET","PAUSED"].includes(row.status);
      if(row.cancelled&&!immediate)return {status:row.status,local:"REQUESTED",provider:"NOT_CONFIRMED"};
      const {rows:[next]}=await db.query<{status:string;version:number}>(`
        UPDATE tasks SET cancel_requested_at=COALESCE(cancel_requested_at,clock_timestamp()),
          status=CASE WHEN $3 THEN 'CANCELLED' ELSE status END,
          reason_code=CASE WHEN $3 THEN 'CHAT_STOPPED_BEFORE_DISPATCH' ELSE reason_code END,
          fence=fence+CASE WHEN $3 THEN 1 ELSE 0 END,version=version+1,updated_at=clock_timestamp()
        WHERE user_id=$1 AND id=$2 RETURNING status,version`,[userId,taskId,immediate]);
      if(!next)throw Error("CHAT_STOP_TASK_MISSING");
      if(immediate&&row.result_ref){
        const {rows:[partial]}=await db.query<{version:number}>(`UPDATE messages SET status='PARTIAL',
          version=version+1,updated_at=clock_timestamp()
          WHERE user_id=$1 AND id=$2 AND conversation_id=$3 AND project_id IS NOT DISTINCT FROM $4::uuid
            AND reply_to_id=$5 AND role='ASSISTANT' AND status='STREAMING' RETURNING version`,
        [userId,row.result_ref,scope.conversation_id,projectId,messageId]);
        if(partial)await appendConversationEvent(db,{userId,conversationId:scope.conversation_id,
          eventType:"MESSAGE_PARTIAL",entityId:row.result_ref,entityVersion:partial.version});
      }
      await appendConversationEvent(db,{userId,conversationId:scope.conversation_id,
        eventType:"TASK_RECOVERED",entityId:taskId,entityVersion:next.version});
      await db.query(`INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at)
        VALUES($1,'USER','CHAT_STOP_REQUESTED','TASK',$2,$3::jsonb,clock_timestamp())`,
      [userId,taskId,JSON.stringify({stopped:immediate})]);
      return {status:next.status,local:immediate?"STOPPED":"REQUESTED",provider:immediate?"NOT_REQUESTED":"NOT_CONFIRMED"};
    })();
    await db.query("COMMIT");
    return result;
  }catch(error){await db.query("ROLLBACK").catch(()=>undefined);throw error;}
  finally{db.release();}
}
