import {z} from "zod";
import {getNativeContract,readBudgetStatus,readRoutineStatus,readContextAnchor,readExecutionProof} from "../skills/native-contracts.js";
import {approvedContract,nativeContractQuota,runApprovedContract} from "../skills/native-contracts-runtime.js";
import type {AuthClient,AuthPool} from "../auth/identity.js";
import type {BrainStepInput,BrainStepOutput} from "../models/brain-adapter.js";
import {publicChatTaskReason} from "./public-task-reason.js";
import {dispatchInternalRead,internalToolVersion} from "../queue/internal-tools.js";

import {runApprovedTaskSkill,taskSkillTool} from "../skills/native-runtime.js";

import {chatToolIds,chatContractIds,resolveRegisteredTool} from "../queue/tool-registry.js";
export const approvedExternalTool=chatToolIds[3];
export const externalReadCatalogVersion=4;
const names=[...chatToolIds,...chatContractIds] as const;
export const scopedSkillCatalogVersion=5;
const scopedSkillIds=new Set<string>(chatContractIds);
export const isScopedChatSkill=(id:string):id is ScopedSkillId=>scopedSkillIds.has(id);
const contractByTool={
  [chatContractIds[0]]:getNativeContract("protecao-de-orcamento-e-quotas")!,
  [chatContractIds[1]]:getNativeContract("vigia")!,
  [chatContractIds[2]]:getNativeContract("ancora")!,
  [chatContractIds[3]]:getNativeContract("knowledge-retrieval")!,
  [chatContractIds[4]]:getNativeContract("prova-de-execucao")!,
  [chatContractIds[5]]:getNativeContract("find-skills")!,
  [chatContractIds[6]]:getNativeContract("contrato-anti-vagueza")!,
};
const localHandlers={
  [chatContractIds[0]]:(db:AuthClient,user:string)=>readBudgetStatus(db,user),
  [chatContractIds[1]]:(db:AuthClient,user:string)=>readRoutineStatus(db,user,true),
  [chatContractIds[2]]:(db:AuthClient,user:string,conversation:string)=>readContextAnchor(db,user,conversation),
};
type ScopedSkillId=typeof chatContractIds[number];
const commandByName={
  memory:chatContractIds[3],proof:chatContractIds[4],skills:chatContractIds[5],check:chatContractIds[6],
} as const;
/** Read-only commands use the owner message, never arbitrary model arguments. */
export function scopedSkillCommand(source:string|null){
  const m=source?.trim().match(/^\/(memory|proof|skills|check)\s+([\s\S]+)$/);
  if(!m)return null;
  const command=m[1] as keyof typeof commandByName, text=m[2]!.trim();
  const toolId=commandByName[command];
  const input=contractByTool[toolId].inputSchema.safeParse(command==="proof"?{taskId:text}:command==="check"?{request:text}:{query:text});
  return input.success?{toolId,input:input.data}:null;
}
async function runScopedContract(db:AuthClient,userId:string,taskId:string,conversationId:string,id:ScopedSkillId,allowRecall:boolean){
  if(Object.hasOwn(localHandlers,id))
    return localHandlers[id as keyof typeof localHandlers](db,userId,conversationId);
  if(id===chatContractIds[3]&&!allowRecall)return null;
  const {rows:[source]}=await db.query<{content_text:string|null}>(`
    SELECT m.content_text FROM tasks t JOIN messages m ON m.id=t.source_message_id AND m.user_id=t.user_id
      AND m.conversation_id=t.conversation_id AND m.project_id IS NULL AND m.role='USER'
    WHERE t.user_id=$1 AND t.id=$2 AND t.conversation_id=$3 AND t.project_id IS NULL AND t.kind='CHAT'
      AND t.status IN ('RUNNING','RECONCILING') AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
    FOR SHARE OF m`,[userId,taskId,conversationId]);
  const command=scopedSkillCommand(source?.content_text??null);
  if(!command||command.toolId!==id)return null;
  if(id===chatContractIds[4]){
    const input=z.object({taskId:z.string().uuid()}).strict().parse(command.input);
    return readExecutionProof(db,userId,input,true);
  }
  return contractByTool[id].run(db,userId,command.input);
}
export const scopedSkillGrant=z.object({toolId:z.enum(chatContractIds),approvalRef:z.string().uuid(),version:z.number().int().positive()}).strict();
type ScopedSkillGrant=z.infer<typeof scopedSkillGrant>;
export async function approvedScopedChatSkills(db:Pick<AuthPool,"query">,userId:string,source:string|null=null,allowRecall=false){
  const result:ScopedSkillGrant[]=[];
  const command=scopedSkillCommand(source);
  const eligible=command?(command.toolId===chatContractIds[3]&&!allowRecall?[]:[command.toolId]):chatContractIds.slice(0,3);
  for(const toolId of eligible){
    const approval=await approvedContract(db,userId,contractByTool[toolId]);
    if(approval)result.push({toolId,...approval});
  }
  return result;
}
export const scopedSkillOffer=(toolId:ScopedSkillId):BrainStepInput["tools"][number]=>({
  toolId,schemaVersion:internalToolVersion,schema:{type:"object",properties:{},required:[],additionalProperties:false}
});
export async function executeScopedChatSkill(db:AuthClient,userId:string,taskId:string,conversationId:string,
    toolId:string,grant:ScopedSkillGrant|undefined,allowRecall=false){
  if(!grant||grant.toolId!==toolId)return null;
  const id=grant.toolId,contract=contractByTool[id];
  if(!await nativeContractQuota(db,userId,contract.skillId))return null;
  const value=await runApprovedContract(db,{userId,taskId,approvalRef:grant.approvalRef,version:grant.version,contract},
    async()=>{const raw=await runScopedContract(db,userId,taskId,conversationId,id,allowRecall);return raw===null?null:contract.outputSchema.parse(raw);});
  if(value===null)return null;
  const proof=prefix+JSON.stringify(receipt.parse({version:1,toolId:id,taskId,conversationId,rows:[],skillResult:value}));
  return Buffer.byteLength(proof,"utf8")<=4096?proof:null;
}

const name=z.enum(names);
type ChatReadTool=z.infer<typeof name>;
export const chatReadCatalogVersion=2;
export const nativeSkillCatalogVersion=3;
const schemaVersion=internalToolVersion, prefix="AION_CHAT_TOOL_V1:";
const taskStatus=z.string().regex(/^[A-Z_]{1,32}$/);
const receipt=z.object({
  version:z.literal(1),toolId:name,taskId:z.string().uuid(),conversationId:z.string().uuid(),
  rows:z.array(z.object({status:taskStatus,reason:z.string().regex(/^[A-Z_]{1,64}$/).nullable()}).strict()).max(5),
  consentHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),skillResult:z.unknown().optional()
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
    if(!parsed.success||!resolveRegisteredTool(call,"BRAIN_PROPOSAL"))return null;
    if(isScopedChatSkill(parsed.data))return catalogVersion===scopedSkillCatalogVersion?parsed.data:null;
    if(catalogVersion===1)return parsed.data===names[0]?parsed.data:null;
    if(catalogVersion===chatReadCatalogVersion)return parsed.data===taskSkillTool||parsed.data===approvedExternalTool?null:parsed.data;
    if(catalogVersion===nativeSkillCatalogVersion)return parsed.data===approvedExternalTool?null:parsed.data;
    return catalogVersion===externalReadCatalogVersion||catalogVersion===scopedSkillCatalogVersion?parsed.data:null;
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
  if(toolId===approvedExternalTool||isScopedChatSkill(toolId))return null;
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
  if(rows.length>chatToolIds.length+1)throw Error("CHAT_TOOL_CHAIN_LIMIT");
  const seen=new Set<string>();
  return rows.map((row,index)=>{
    if(row.version_no!==index+1||Buffer.byteLength(row.output_ref,"utf8")>4096)throw Error("CHAT_TOOL_PROOF_INVALID");
    const {rows:results,toolId:registered,consentHash,skillResult,...scope}=receipt.parse(JSON.parse(row.output_ref.slice(prefix.length)));
    if((registered===approvedExternalTool)!==Boolean(consentHash)||(registered===approvedExternalTool&&results.length))throw Error("CHAT_TOOL_PROOF_INVALID");
    if(scope.taskId!==taskId||scope.conversationId!==conversationId||seen.has(registered))throw Error("CHAT_TOOL_SCOPE_CHANGED");
    if(isScopedChatSkill(registered)){
      if(consentHash||results.length||skillResult===undefined)throw Error("CHAT_TOOL_PROOF_INVALID");
      const parsed=contractByTool[registered as ScopedSkillId].outputSchema.parse(skillResult);
      seen.add(registered);
      return {toolId:registered,consentHash:undefined,text:JSON.stringify({tool:registered,result:parsed})};
    }
    if(skillResult!==undefined)throw Error("CHAT_TOOL_PROOF_INVALID");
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
