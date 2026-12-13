import {createHash} from "node:crypto";
import type {AuthClient,AuthPool} from "../auth/identity.js";

const kind="AION_PROJECT_CHAT_LAB_V1";
const route="INTERNAL_PROJECT_CHAT_LAB_V1";
const sha=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function tx<T>(pool:AuthPool,work:(db:AuthClient)=>Promise<T>):Promise<T>{
  const db=await pool.connect();
  try{await db.query("BEGIN");const out=await work(db);await db.query("COMMIT");return out;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
type TaskReceipt={messageId:string;taskId:string};
type Scope={ownerId:string;projectId:string};
async function lockProject(db:AuthClient,{ownerId,projectId}:Scope){
  const {rows}=await db.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE",[ownerId,projectId]);
  return rows.length===1;
}

/** Private deterministic PostgreSQL fixture. No HTTP route or hosted wake. */
export async function admitProjectLab(pool:AuthPool,input:Scope&{requestId:string;text:string}){
  const {ownerId,text}=input,projectId=input.projectId.toLowerCase(),requestId=input.requestId.toLowerCase();
  if(!uuid.test(projectId)||!uuid.test(requestId)||!text.trim()||text.includes(String.fromCharCode(0))||Buffer.byteLength(text,"utf8")>4096)
    throw Error("PROJECT_LAB_INVALID");
  const requestHash=sha(JSON.stringify([kind,projectId,text]));
  return tx(pool,async db=>{
    if(!await lockProject(db,{ownerId,projectId}))return {kind:"NOT_FOUND"} as const;
    await db.query("INSERT INTO conversations(user_id,kind) VALUES($1,'MAIN') ON CONFLICT(user_id) WHERE kind='MAIN' DO NOTHING",[ownerId]);
    const {rows:[conversation]}=await db.query<{id:string}>("SELECT id FROM conversations WHERE user_id=$1 AND kind='MAIN' FOR UPDATE",[ownerId]);
    if(!conversation)throw Error("PROJECT_LAB_CONVERSATION_MISSING");
    const {rows:[prior]}=await db.query<{payload_hash:string;response_ref:string|null}>(`
      SELECT payload_hash,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3
    `,[ownerId,route,requestId]);
    if(prior){
      if(prior.payload_hash!==requestHash)return {kind:"CONFLICT"} as const;
      if(!prior.response_ref)throw Error("PROJECT_LAB_RECEIPT_MISSING");
      return {kind:"ACCEPTED",receipt:JSON.parse(prior.response_ref) as TaskReceipt} as const;
    }
    const {rows:[message]}=await db.query<{id:string}>(`
      INSERT INTO messages(user_id,conversation_id,project_id,role,status,seq,content_text)
      SELECT $1,$2,$3,'USER','RECEIVED',COALESCE(MAX(seq),0)+1,$4 FROM messages WHERE user_id=$1 AND conversation_id=$2 RETURNING id
    `,[ownerId,conversation.id,projectId,text]);
    if(!message)throw Error("PROJECT_LAB_MESSAGE_MISSING");
    const {rows:[task]}=await db.query<{id:string}>(`
      INSERT INTO tasks(user_id,conversation_id,project_id,kind,title,objective,acceptance,authorized_scope,status,source_message_id,request_hash)
      VALUES($1,$2,$3,'CHAT','Private fixture','Verify project scope','{}',$4::jsonb,'QUEUED',$5,$6) RETURNING id
    `,[ownerId,conversation.id,projectId,JSON.stringify({kind,projectId}),message.id,requestHash]);
    if(!task)throw Error("PROJECT_LAB_TASK_MISSING");
    const receipt={messageId:message.id,taskId:task.id};
    await db.query(`INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,response_ref,status)
      VALUES($1,$2,$3,$4,$5,'COMPLETE')`,[ownerId,route,requestId,requestHash,JSON.stringify(receipt)]);
    return {kind:"ACCEPTED",receipt} as const;
  });
}

/** Resume safely by re-running the same explicit task after process loss: work
 * and result are a single transaction; no provider, effects, outbox or events. */
export async function consumeProjectLab(pool:AuthPool,input:Scope&{taskId:string}){
  const {ownerId,taskId}=input,projectId=input.projectId.toLowerCase();
  if(!uuid.test(projectId)||!uuid.test(taskId))throw Error("PROJECT_LAB_INVALID");
  return tx(pool,async db=>{
    if(!await lockProject(db,{ownerId,projectId}))return {kind:"NOT_FOUND"} as const;
    const {rows:[conversation]}=await db.query<{id:string}>("SELECT id FROM conversations WHERE user_id=$1 AND kind='MAIN' FOR UPDATE",[ownerId]);
    if(!conversation)return {kind:"NOT_FOUND"} as const;
    const {rows:[task]}=await db.query<{status:string;source_message_id:string;source_text:string;request_hash:string;result_ref:string|null}>(`
      SELECT t.status,t.source_message_id,m.content_text AS source_text,t.request_hash,t.result_ref FROM tasks t JOIN messages m ON
        m.user_id=t.user_id AND m.id=t.source_message_id AND m.project_id=t.project_id AND m.conversation_id=t.conversation_id
      WHERE t.user_id=$1 AND t.project_id=$2 AND t.id=$3 AND t.conversation_id=$4 AND t.kind='CHAT'
        AND t.authorized_scope->>'kind'=$5 AND t.authorized_scope->>'projectId'=($2::uuid)::text AND m.role='USER'
        AND m.content_text IS NOT NULL AND m.content_ref IS NULL
        AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
      FOR UPDATE OF t,m
    `,[ownerId,projectId,taskId,conversation.id,kind]);
    if(!task||task.request_hash!==sha(JSON.stringify([kind,projectId,task.source_text])))return {kind:"NOT_FOUND"} as const;
    if(task.status==="COMPLETED"&&task.result_ref&&uuid.test(task.result_ref)){
      const {rows:[reply]}=await db.query<{id:string}>(
        "SELECT id FROM messages WHERE user_id=$1 AND conversation_id=$2 AND project_id=$3 AND id=$4 AND reply_to_id=$5 AND role='ASSISTANT' AND status='COMPLETE'",
        [ownerId,conversation.id,projectId,task.result_ref,task.source_message_id]);
      return reply?{kind:"COMPLETED",replyId:reply.id} as const:{kind:"NOT_FOUND"} as const;
    }
    if(task.status!=="QUEUED"||task.result_ref!==null)return {kind:"NOT_FOUND"} as const;
    const {rows:[reply]}=await db.query<{id:string}>(`
      INSERT INTO messages(user_id,conversation_id,project_id,reply_to_id,role,status,seq,content_text)
      SELECT $1,$2,$3,$4,'ASSISTANT','COMPLETE',COALESCE(MAX(seq),0)+1,'[Local test] Project scope verified.'
      FROM messages WHERE user_id=$1 AND conversation_id=$2 RETURNING id
    `,[ownerId,conversation.id,projectId,task.source_message_id]);
    if(!reply)throw Error("PROJECT_LAB_REPLY_MISSING");
    await db.query("UPDATE tasks SET status='COMPLETED',result_version=1,result_ref=$4,version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND project_id=$2 AND id=$3",
      [ownerId,projectId,taskId,reply.id]);
    return {kind:"COMPLETED",replyId:reply.id} as const;
  });
}
