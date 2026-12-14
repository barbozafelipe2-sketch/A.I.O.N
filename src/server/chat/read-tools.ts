import {z} from "zod";
import type {AuthClient,AuthPool} from "../auth/identity.js";
import type {BrainStepInput,BrainStepOutput} from "../models/brain-adapter.js";
import {publicChatTaskReason} from "./public-task-reason.js";
import {dispatchInternalRead,internalToolVersion} from "../queue/internal-tools.js";

import {runApprovedTaskSkill,taskSkillTool} from "../skills/native-runtime.js";

export const approvedExternalTool="aion_approved_external_read" as const;
export const externalReadCatalogVersion=4;
const names=["aion_recent_chat_status","aion_recent_mission_status",taskSkillTool,approvedExternalTool] as const;
const name=z.enum(names);
type ChatReadTool=z.infer<typeof name>;
export const chatReadCatalogVersion=2;
export const nativeSkillCatalogVersion=3;
const schemaVersion=internalToolVersion, prefix="AION_CHAT_TOOL_V1:";
const args=z.object({}).strict();
const taskStatus=z.string().regex(/^[A-Z_]{1,32}$/);
const receipt=z.object({
  version:z.literal(1),toolId:name,taskId:z.string().uuid(),conversationId:z.string().uuid(),
  rows:z.array(z.object({status:taskStatus,reason:z.string().regex(/^[A-Z_]{1,64}$/).nullable()}).strict()).max(5),
  consentHash:z.string().regex(/^[a-f0-9]{64}$/).optional()
}).strict();

export const chatReadTools:BrainStepInput["tools"]=names.slice(0,2).map(toolId=>({
  toolId,schemaVersion,schema:{type:"object",properties:{},required:[],additionalProperties:false}
}));

export const chatSkillTools:BrainStepInput["tools"]=[...chatReadTools,{
  toolId:taskSkillTool,schemaVersion,schema:{type:"object",properties:{},required:[],additionalProperties:false}
}];

export function selectChatReadTool(result:BrainStepOutput,catalogVersion:number):ChatReadTool|null{
  if(result.status!=="COMPLETE"||result.contentSegments.length)return null;
  const parse=(call:{toolId:string;schemaVersion:string;args:unknown})=>{
    const parsed=name.safeParse(call.toolId);
    if(!parsed.success||call.schemaVersion!==schemaVersion||!args.safeParse(call.args).success)return null;
    if(catalogVersion===1)return parsed.data===names[0]?parsed.data:null;
    if(catalogVersion===chatReadCatalogVersion)return parsed.data===taskSkillTool||parsed.data===approvedExternalTool?null:parsed.data;
    if(catalogVersion===nativeSkillCatalogVersion)return parsed.data===approvedExternalTool?null:parsed.data;
    return catalogVersion===externalReadCatalogVersion?parsed.data:null;
  };
  const [call]=result.toolCalls;
  if(result.finishReason==="TOOL_PROPOSAL"&&call&&result.toolCalls.length===1&&result.proposals.length===0)return parse(call);
  const [proposal]=result.proposals;
  if(result.finishReason==="STOP"&&result.toolCalls.length===0&&result.proposals.length===1&&proposal?.kind==="REQUEST_TOOL")
    return parse(proposal);
  return null;
}

export const acceptsChatReadTool=(result:BrainStepOutput)=>selectChatReadTool(result,chatReadCatalogVersion)!==null;

/** Called inside the existing settled-step transaction and after ownership,
 * pause/cancel and approval checks. Only local status codes from the same
 * main chat can leave this reader, never message text or project data. */
export async function executeChatReadTool(db:AuthClient,userId:string,taskId:string,conversationId:string,toolId:ChatReadTool=names[0],
    approval?:{approvalRef:string;version:number}){
  if(toolId===approvedExternalTool)return null;
  const read=()=>dispatchInternalRead(db,{toolId:toolId===taskSkillTool?"aion_recent_mission_status":toolId,schemaVersion,args:{}},
    {scope:{userId,taskId,conversationId},channel:"BRAIN_PROPOSAL",enabled:true});
  const rows=toolId===taskSkillTool?(approval?await runApprovedTaskSkill(db,{userId,taskId,...approval},read):null):await read();
  if(!rows)return null;
  return prefix+JSON.stringify(receipt.parse({version:1,toolId,taskId,conversationId,
    rows:rows.map(row=>({status:row.status,reason:publicChatTaskReason(row.reason_code)}))}));
}

/** The tool receipt is immutable within the completed first step and is
 * replayed as data, without re-reading the live list on a paid continuation. */
export async function readChatToolContexts(pool:Pick<AuthPool,"query">,userId:string,taskId:string,conversationId:string,beforeVersion=2147483647){
  const {rows}=await pool.query<{output_ref:string;version_no:number}>(`
    SELECT s.output_ref,p.version_no FROM steps s JOIN tasks t ON t.id=s.task_id AND t.user_id=s.user_id
    JOIN users u ON u.id=t.user_id AND u.status='ACTIVE'
    JOIN plan_versions p ON p.id=s.plan_version_id AND p.task_id=t.id AND p.user_id=t.user_id
    JOIN operations o ON o.step_id=s.id AND o.task_id=t.id AND o.user_id=t.user_id
    JOIN budget_reservations r ON r.operation_id=o.id AND r.user_id=o.user_id AND r.attempt_no=1
    WHERE t.id=$1 AND t.user_id=$2 AND t.conversation_id=$3 AND t.project_id IS NULL AND t.kind='CHAT'
      AND t.status IN ('RUNNING','RECONCILING') AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
      AND p.version_no<$6 AND s.step_key='brain:'||p.version_no::text AND s.status='DONE'
      AND o.tool_id='brain.generate' AND o.status='CONFIRMED' AND r.status='SETTLED'
      AND left(s.output_ref,$4)= $5
    ORDER BY p.version_no LIMIT 5
  `,[taskId,userId,conversationId,prefix.length,prefix,beforeVersion]);
  if(rows.length>names.length)throw Error("CHAT_TOOL_CHAIN_LIMIT");
  const seen=new Set<string>();
  return rows.map((row,index)=>{
    if(row.version_no!==index+1||row.output_ref.length>4096)throw Error("CHAT_TOOL_PROOF_INVALID");
    const {rows:results,toolId:registered,consentHash,...scope}=receipt.parse(JSON.parse(row.output_ref.slice(prefix.length)));
    if((registered===approvedExternalTool)!==Boolean(consentHash)||(registered===approvedExternalTool&&results.length))throw Error("CHAT_TOOL_PROOF_INVALID");
    if(scope.taskId!==taskId||scope.conversationId!==conversationId||seen.has(registered))throw Error("CHAT_TOOL_SCOPE_CHANGED");
    seen.add(registered);
    return {toolId:registered,...(consentHash?{consentHash}:{}),text:JSON.stringify(registered===approvedExternalTool?{tool:registered,requestRecorded:true}:{tool:registered,statuses:results})};
  });
}
/** Compatibility for callers expecting the original first receipt. */
export async function readChatToolContext(pool:AuthPool,userId:string,taskId:string,conversationId:string){
  return (await readChatToolContexts(pool,userId,taskId,conversationId,2))[0]??null;
}

/** Only a request receipt; it is not evidence that the external call occurred. */
export function externalRequestReceipt(userTaskId:string,conversationId:string,consentHash:string){
  return prefix+JSON.stringify(receipt.parse({version:1,toolId:approvedExternalTool,taskId:userTaskId,conversationId,rows:[],consentHash}));
}
export const externalReadTool:BrainStepInput["tools"][number]={toolId:approvedExternalTool,schemaVersion,schema:{type:"object",properties:{},required:[],additionalProperties:false}};
