import {z} from "zod";
import type {AuthClient,AuthPool} from "../auth/identity.js";
import type {BrainStepInput,BrainStepOutput} from "../models/brain-adapter.js";
import {publicChatTaskReason} from "./public-task-reason.js";

const toolId="aion_recent_chat_status", schemaVersion="1", prefix="AION_CHAT_TOOL_V1:";
const args=z.object({}).strict();
const taskStatus=z.string().regex(/^[A-Z_]{1,32}$/);
const receipt=z.object({
  version:z.literal(1),toolId:z.literal(toolId),taskId:z.string().uuid(),conversationId:z.string().uuid(),
  rows:z.array(z.object({status:taskStatus,reason:z.string().regex(/^[A-Z_]{1,64}$/).nullable()}).strict()).max(5)
}).strict();

export const chatReadTools:BrainStepInput["tools"]=[{
  toolId,schemaVersion,schema:{type:"object",properties:{},required:[],additionalProperties:false}
}];

export function acceptsChatReadTool(result:BrainStepOutput){
  if(result.status!=="COMPLETE"||result.contentSegments.length)return false;
  const [call]=result.toolCalls;
  if(result.finishReason==="TOOL_PROPOSAL"&&result.toolCalls.length===1&&result.proposals.length===0){
    return call?.toolId===toolId&&call.schemaVersion===schemaVersion&&args.safeParse(call.args).success;
  }
  const [proposal]=result.proposals;
  return result.finishReason==="STOP"&&result.toolCalls.length===0&&result.proposals.length===1&&proposal?.kind==="REQUEST_TOOL"
    &&proposal.toolId===toolId&&proposal.schemaVersion===schemaVersion&&args.safeParse(proposal.args).success;
}

/** Called inside the existing settled-step transaction and after ownership,
 * pause/cancel and approval checks. Only local status codes from the same
 * main chat can leave this reader, never message text or project data. */
export async function executeChatReadTool(db:AuthClient,userId:string,taskId:string,conversationId:string){
  const {rows}=await db.query<{status:string;reason_code:string|null}>(`
    SELECT t.status,t.reason_code FROM tasks t
    JOIN users u ON u.id=t.user_id AND u.status='ACTIVE'
    JOIN conversations c ON c.id=t.conversation_id AND c.user_id=t.user_id AND c.kind='MAIN'
    WHERE t.user_id=$1 AND t.conversation_id=$2 AND t.id<>$3
      AND t.kind='CHAT' AND t.project_id IS NULL
    ORDER BY t.created_at DESC,t.id DESC LIMIT 5
  `,[userId,conversationId,taskId]);
  return prefix+JSON.stringify(receipt.parse({version:1,toolId,taskId,conversationId,
    rows:rows.map(row=>({status:row.status,reason:publicChatTaskReason(row.reason_code)}))}));
}

/** The tool receipt is immutable within the completed first step and is
 * replayed as data, without re-reading the live list on a paid continuation. */
export async function readChatToolContext(pool:AuthPool,userId:string,taskId:string,conversationId:string){
  const {rows:[row]}=await pool.query<{output_ref:string}>(`
    SELECT s.output_ref FROM steps s JOIN tasks t ON t.id=s.task_id AND t.user_id=s.user_id
    JOIN users u ON u.id=t.user_id AND u.status='ACTIVE'
    JOIN plan_versions p ON p.id=s.plan_version_id AND p.task_id=t.id AND p.user_id=t.user_id
    JOIN operations o ON o.step_id=s.id AND o.task_id=t.id AND o.user_id=t.user_id
    JOIN budget_reservations r ON r.operation_id=o.id AND r.user_id=o.user_id AND r.attempt_no=1
    WHERE t.id=$1 AND t.user_id=$2 AND t.conversation_id=$3 AND t.project_id IS NULL AND t.kind='CHAT'
      AND t.status='RUNNING' AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
      AND p.version_no=1 AND s.step_key='brain:1' AND s.status='DONE'
      AND o.tool_id='brain.generate' AND o.status='CONFIRMED' AND r.status='SETTLED'
      AND left(s.output_ref,$4)= $5
  `,[taskId,userId,conversationId,prefix.length,prefix]);
  if(!row)return null;
  if(row.output_ref.length>4096)throw Error("CHAT_TOOL_PROOF_INVALID");
  const {rows:results,toolId:registered,...scope}=receipt.parse(JSON.parse(row.output_ref.slice(prefix.length)));
  if(scope.taskId!==taskId||scope.conversationId!==conversationId)throw Error("CHAT_TOOL_SCOPE_CHANGED");
  return {toolId:registered,text:JSON.stringify({tool:registered,statuses:results})};
}
