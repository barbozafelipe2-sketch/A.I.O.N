import {investigationToolIds,investigationToolId,parseInvestigationRequest,investigationKey,investigationRequest,type InvestigationRequest,type InvestigationToolId} from "./investigation-contract.js";
import {researchMode,type ResearchMode} from "./research-intent.js";
import {z} from "zod";
import {getNativeContract,readBudgetStatus,readRoutineStatus,readContextAnchor,readExecutionProof} from "../skills/native-contracts.js";
import {approvedContract,nativeContractQuota,runApprovedContract} from "../skills/native-contracts-runtime.js";
import type {AuthClient,AuthPool} from "../auth/identity.js";
import type {BrainStepInput,BrainStepOutput} from "../models/brain-adapter.js";
import {publicChatTaskReason} from "./public-task-reason.js";
import {dispatchInternalRead,internalToolVersion} from "../queue/internal-tools.js";

import {runApprovedTaskSkill,taskSkillTool} from "../skills/native-runtime.js";

import {chatToolIds,chatContractIds,chatToolDescriptions,scopedSkillSelector,semanticSkillArgs,resolveRegisteredTool} from "../queue/tool-registry.js";
export const approvedExternalTool=chatToolIds[3];
export const externalReadCatalogVersion=4;
const names=[...chatToolIds,...chatContractIds,...investigationToolIds] as const;
export const scopedSkillCatalogVersion=5;
export const semanticChatCatalogVersion=6;
export const investigationChatCatalogVersion=7;
export const maxChatToolReceipts=5;
export const maxInvestigationReceipts=119;
export function repeatableChatSkill(id:string){return id===chatContractIds[3]||id===chatContractIds[5];}
export function chatToolInvocationKey(id:string,query?:string){
  return repeatableChatSkill(id)&&query?id+":"+query.trim().normalize("NFKC").toLowerCase():id;
}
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
async function runScopedContract(db:AuthClient,userId:string,taskId:string,conversationId:string,id:ScopedSkillId,allowRecall:boolean,semantic?:{query?:string},onQuery?:(query:string)=>void){
  if(Object.hasOwn(localHandlers,id))
    return localHandlers[id as keyof typeof localHandlers](db,userId,conversationId);
  if(id===chatContractIds[3]&&!allowRecall)return null;
  const {rows:[source]}=await db.query<{content_text:string|null}>(`
    SELECT m.content_text FROM tasks t JOIN messages m ON m.id=t.source_message_id AND m.user_id=t.user_id
      AND m.conversation_id=t.conversation_id AND m.project_id IS NULL AND m.role='USER'
    WHERE t.user_id=$1 AND t.id=$2 AND t.conversation_id=$3 AND t.project_id IS NULL AND t.kind='CHAT'
      AND t.status IN ('RUNNING','RECONCILING') AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
    FOR SHARE OF m`,[userId,taskId,conversationId]);
  const text=source?.content_text??null;
  const command=scopedSkillCommand(text);
  let input:unknown;
  if(command){
    if(command.toolId!==id)return null;
    input=command.input;
    if(semantic&&id===chatContractIds[3])input={...z.object({query:z.string()}).parse(input),limit:5};
  }else if(semantic&&text){
    if(id===chatContractIds[4]){
      const named=text.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi)??[];
      if(named.length>1)return null;
      const {rows:[prior]}=named.length?{rows:[{id:named[0]}]}:await db.query<{id:string}>(`
        SELECT p.id FROM tasks p JOIN tasks t ON t.user_id=p.user_id AND t.conversation_id=p.conversation_id
        WHERE t.user_id=$1 AND t.id=$2 AND p.id<>t.id AND p.project_id IS NULL AND p.root_task_id IS NULL
          AND p.created_at<t.created_at ORDER BY p.created_at DESC,p.id DESC LIMIT 1`,[userId,taskId]);
      if(!prior)return null;
      input={taskId:prior.id};
    }else if(id===chatContractIds[6]){
      input={request:text};
    }else{
      const query=semantic.query?.trim();
      // Local search only: the model cannot select an arbitrary memory topic.
      if(!query||!text.toLocaleLowerCase().includes(query.toLocaleLowerCase()))return null;
      input={query,...(id===chatContractIds[3]?{limit:5}:{})};
    }
  }else return null;
  const parsed=contractByTool[id].inputSchema.safeParse(input);
  if(!parsed.success)return null;
  if(id===chatContractIds[4])return readExecutionProof(db,userId,z.object({taskId:z.string().uuid()}).parse(parsed.data),true);
  if(id===chatContractIds[3])onQuery?.(z.object({query:z.string()}).parse(parsed.data).query);
  return contractByTool[id].run(db,userId,parsed.data);
}
export const scopedSkillGrant=z.object({toolId:z.enum(chatContractIds),approvalRef:z.string().uuid(),version:z.number().int().positive()}).strict();
type ScopedSkillGrant=z.infer<typeof scopedSkillGrant>;
export async function approvedScopedChatSkills(db:Pick<AuthPool,"query">,userId:string,source:string|null=null,allowRecall=false){
  const result:ScopedSkillGrant[]=[];
  const command=scopedSkillCommand(source);
  const eligible=command?(command.toolId===chatContractIds[3]&&!allowRecall?[]:[command.toolId]):chatContractIds.filter(id=>id!==chatContractIds[3]||allowRecall).filter(id=>source||chatContractIds.slice(0,3).includes(id as typeof chatContractIds[number]));
  for(const toolId of eligible){
    const approval=await approvedContract(db,userId,contractByTool[toolId]);
    if(approval)result.push({toolId,...approval});
  }
  return result;
}
export const scopedSkillOffer=(toolId:ScopedSkillId):BrainStepInput["tools"][number]=>({
  toolId,schemaVersion:internalToolVersion,description:chatToolDescriptions[toolId],schema:{type:"object",properties:{},required:[],additionalProperties:false}
});
export function semanticSkillOffer(grants:readonly ScopedSkillGrant[]):BrainStepInput["tools"][number]{
  return {toolId:scopedSkillSelector,schemaVersion:internalToolVersion,
    description:"Choose one available approved local skill: "+grants.map(g=>g.toolId+": "+chatToolDescriptions[g.toolId]).join(" "),
    schema:{type:"object",properties:{skill:{type:"string",enum:grants.map(g=>g.toolId)},
      query:{type:"string",minLength:1,maxLength:120,description:"For memory or skill catalogue only: exact literal topic in current owner request."}},
      required:["skill"],additionalProperties:false}};
}
export async function executeScopedChatSkill(db:AuthClient,userId:string,taskId:string,conversationId:string,
    toolId:string,grant:ScopedSkillGrant|undefined,allowRecall=false,semantic?:{query?:string}){
  if(!grant||grant.toolId!==toolId)return null;
  const id=grant.toolId,contract=contractByTool[id];
  if(!await nativeContractQuota(db,userId,contract.skillId))return semantic?scopedSkillFailure(taskId,conversationId,id,semantic.query):null;
  let usedQuery:string|undefined;
  const value=await runApprovedContract(db,{userId,taskId,approvalRef:grant.approvalRef,version:grant.version,contract},
    async()=>{const raw=await runScopedContract(db,userId,taskId,conversationId,id,allowRecall,semantic,q=>{usedQuery=q;});return raw===null?null:contract.outputSchema.parse(raw);});
  if(value===null)return semantic?scopedSkillFailure(taskId,conversationId,id,semantic.query):null;
  const proof=prefix+JSON.stringify(receipt.parse({version:1,toolId:id,taskId,conversationId,rows:[],skillResult:value,...(semantic?{skillGrant:grant,...(usedQuery?{skillQuery:usedQuery}:{}),...(semantic.query?{skillRequest:semantic.query}:{})}:{})}));
  return Buffer.byteLength(proof,"utf8")<=4096?proof:semantic?scopedSkillFailure(taskId,conversationId,id,semantic.query):null;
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
  consentHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),query:z.string().min(3).max(240).optional(),researchMode:researchMode.optional(),locality:z.string().min(3).max(80).optional(),skillGrant:scopedSkillGrant.optional(),skillQuery:z.string().max(120).optional(),skillRequest:z.string().trim().min(1).max(120).optional(),skillFailure:z.literal("SKILL_RESULT_UNAVAILABLE").optional(),skillResult:z.unknown().optional(),investigation:investigationRequest.optional(),repeatRejected:z.literal(true).optional()
}).strict();

function scopedSkillFailure(taskId:string,conversationId:string,toolId:ScopedSkillId,query?:string){
  return prefix+JSON.stringify(receipt.parse({version:1,toolId,taskId,conversationId,rows:[],skillFailure:"SKILL_RESULT_UNAVAILABLE",...(query?{skillRequest:query}:{})}));
}
export const chatReadTools:BrainStepInput["tools"]=chatToolIds.slice(0,2).map(toolId=>({
  toolId,schemaVersion,description:chatToolDescriptions[toolId],schema:{type:"object",properties:{},required:[],additionalProperties:false}
}));

export const chatSkillTools:BrainStepInput["tools"]=[...chatReadTools,{
  toolId:taskSkillTool,schemaVersion,description:chatToolDescriptions[taskSkillTool],schema:{type:"object",properties:{},required:[],additionalProperties:false}
}];

export function selectChatReadInvocation(result:BrainStepOutput,catalogVersion:number){
  if(result.status!=="COMPLETE"||result.contentSegments.length)return null;
  const parse=(call:{toolId:string;schemaVersion:string;args:unknown}):{toolId:ChatReadTool;offeredId:string;args:{query?:string;researchMode?:ResearchMode;locality?:string};semantic:boolean;investigation?:InvestigationRequest}|null=>{
    if(!resolveRegisteredTool(call,"BRAIN_PROPOSAL"))return null;
    const investigation=investigationToolId.safeParse(call.toolId);
    if(investigation.success){
      if(catalogVersion!==investigationChatCatalogVersion)return null;
      const request=parseInvestigationRequest(investigation.data,call.args);
      return request?{toolId:investigation.data,offeredId:investigation.data,args:{},semantic:false,investigation:request}:null;
    }
    if(call.toolId===scopedSkillSelector){
      const parsed=semanticSkillArgs.safeParse(call.args);
      if(catalogVersion!==semanticChatCatalogVersion&&catalogVersion!==investigationChatCatalogVersion||!parsed.success)return null;
      const {skill,query}=parsed.data;
      if(query!==undefined&&skill!==chatContractIds[3]&&skill!==chatContractIds[5])return null;
      return {toolId:skill,offeredId:scopedSkillSelector,args:{...(query?{query}:{})} as {query?:string;researchMode?:ResearchMode;locality?:string},semantic:true};
    }
    const parsed=name.safeParse(call.toolId);
    if(!parsed.success)return null;
    const id=parsed.data,args=call.args as {query?:string;researchMode?:ResearchMode;locality?:string};
    if((args.query!==undefined||args.researchMode!==undefined||args.locality!==undefined)&&(id!==approvedExternalTool||catalogVersion!==semanticChatCatalogVersion&&catalogVersion!==investigationChatCatalogVersion))return null;
    if(args.locality!==undefined&&args.researchMode!=="LOCATE_PLACES")return null;
    if(isScopedChatSkill(id)&&catalogVersion!==scopedSkillCatalogVersion)return null;
    if(catalogVersion===1&&id!==names[0])return null;
    if(catalogVersion===chatReadCatalogVersion&&(id===taskSkillTool||id===approvedExternalTool))return null;
    if(catalogVersion===nativeSkillCatalogVersion&&id===approvedExternalTool)return null;
    if(![1,chatReadCatalogVersion,nativeSkillCatalogVersion,externalReadCatalogVersion,scopedSkillCatalogVersion,semanticChatCatalogVersion,investigationChatCatalogVersion].includes(catalogVersion))return null;
    return {toolId:id,offeredId:id,args,semantic:false};
  };
  const [call]=result.toolCalls;
  if(result.finishReason==="TOOL_PROPOSAL"&&call&&result.toolCalls.length===1&&result.proposals.length===0)return parse(call);
  const [proposal]=result.proposals;
  if(result.finishReason==="STOP"&&result.toolCalls.length===0&&result.proposals.length===1&&proposal?.kind==="REQUEST_TOOL")return parse(proposal);
  return null;
}
export function selectChatReadTool(result:BrainStepOutput,catalogVersion:number):ChatReadTool|null{
  return selectChatReadInvocation(result,catalogVersion)?.toolId??null;
}

export const acceptsChatReadTool=(result:BrainStepOutput)=>selectChatReadTool(result,chatReadCatalogVersion)!==null;

/** Called inside the existing settled-step transaction and after ownership,
 * pause/cancel and approval checks. Only local status codes from the same
 * main chat can leave this reader, never message text or project data. */
export async function executeChatReadTool(db:AuthClient,userId:string,taskId:string,conversationId:string,toolId:ChatReadTool=names[0],
    approval?:{approvalRef:string;version:number}){
  if(toolId!==chatToolIds[0]&&toolId!==chatToolIds[1]&&toolId!==taskSkillTool)return null;
  const read=()=>dispatchInternalRead(db,{toolId:toolId===taskSkillTool?"aion_recent_mission_status":toolId,schemaVersion,args:{}},
    {scope:{userId,taskId,conversationId},channel:"BRAIN_PROPOSAL",enabled:true});
  const rows=toolId===taskSkillTool?(approval?await runApprovedTaskSkill(db,{userId,taskId,...approval},read):null):await read();
  if(!rows)return null;
  return prefix+JSON.stringify(receipt.parse({version:1,toolId,taskId,conversationId,
    rows:rows.map(row=>({status:row.status,reason:publicChatTaskReason(row.reason_code)}))}));
}

/** The tool receipt is immutable within the completed first step and is
 * replayed as data, without re-reading the live list on a paid continuation. */
export async function readChatToolContexts(pool:Pick<AuthPool,"query">,userId:string,taskId:string,conversationId:string,beforeVersion=2147483647,lock=false,verifyLive=false){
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
    ORDER BY p.version_no LIMIT 120
  `,[taskId,userId,conversationId,prefix.length,prefix,beforeVersion]);
  if(rows.length>maxInvestigationReceipts)throw Error("CHAT_TOOL_CHAIN_LIMIT");
  const seen=new Set<string>();
  const decoded=await Promise.all(rows.map(async(row,index)=>{
    if(row.version_no!==index+1||Buffer.byteLength(row.output_ref,"utf8")>4096)throw Error("CHAT_TOOL_PROOF_INVALID");
    const {rows:results,toolId:registered,consentHash,query,researchMode,locality,skillResult,skillGrant,skillQuery,skillFailure,skillRequest,investigation,repeatRejected,...scope}=receipt.parse(JSON.parse(row.output_ref.slice(prefix.length)));
    const newTool=investigationToolId.safeParse(registered);
    if(newTool.success){
      const parsed=investigation&&parseInvestigationRequest(registered,investigation.args);
      if(!parsed||parsed.kind!==investigation?.kind||scope.taskId!==taskId||scope.conversationId!==conversationId||consentHash||results.length||skillResult!==undefined||skillGrant||skillQuery||skillFailure||skillRequest||query||researchMode||locality)throw Error("CHAT_TOOL_PROOF_INVALID");
      const key=investigationKey(newTool.data,parsed);
      if(seen.has(key)!==Boolean(repeatRejected))throw Error("CHAT_TOOL_SCOPE_CHANGED");
      seen.add(key);
      return {toolId:registered,key:repeatRejected?key+":repeat:"+row.version_no:key,consentHash:undefined,query:undefined,researchMode:undefined,locality:undefined,text:JSON.stringify({tool:registered,requestRecorded:true}),investigation:parsed,planVersion:row.version_no,repeatRejected:Boolean(repeatRejected)};
    }
    if(investigation||repeatRejected)throw Error("CHAT_TOOL_PROOF_INVALID");
    if((registered===approvedExternalTool)!==Boolean(consentHash)||(registered===approvedExternalTool&&results.length))throw Error("CHAT_TOOL_PROOF_INVALID");
    const key=chatToolInvocationKey(registered,skillRequest);
    if(skillRequest&&!repeatableChatSkill(registered))throw Error("CHAT_TOOL_PROOF_INVALID");
    if(scope.taskId!==taskId||scope.conversationId!==conversationId||seen.has(key)||key!==registered&&seen.has(registered))throw Error("CHAT_TOOL_SCOPE_CHANGED");
    seen.add(key);
    if(registered!==approvedExternalTool&&(query!==undefined||researchMode!==undefined||locality!==undefined))throw Error("CHAT_TOOL_PROOF_INVALID");
    if(locality!==undefined&&researchMode!=="LOCATE_PLACES")throw Error("CHAT_TOOL_PROOF_INVALID");
    if(isScopedChatSkill(registered)){
      if(consentHash||results.length)throw Error("CHAT_TOOL_PROOF_INVALID");
      if(skillFailure){
        if(skillResult!==undefined||skillGrant||skillQuery)throw Error("CHAT_TOOL_PROOF_INVALID");
        return {toolId:registered,key,consentHash:undefined,query:undefined,researchMode:undefined,locality:undefined,text:JSON.stringify({tool:registered,status:skillFailure})};
      }
      if(skillResult===undefined)throw Error("CHAT_TOOL_PROOF_INVALID");
      const parsed=contractByTool[registered as ScopedSkillId].outputSchema.parse(skillResult);
      if(skillGrant&&skillGrant.toolId!==registered)throw Error("CHAT_TOOL_PROOF_INVALID");
      if(skillGrant&&verifyLive){
        const live=await approvedContract(pool,userId,contractByTool[registered],lock);
        if(skillGrant.toolId!==registered||live?.version!==skillGrant.version||live.approvalRef!==skillGrant.approvalRef)throw Error("CHAT_SKILL_APPROVAL_CHANGED");
        if(registered===chatContractIds[3]){
          const current=skillQuery?await contractByTool[registered].run(pool,userId,{query:skillQuery,limit:5}):null;
          if(JSON.stringify(current)!==JSON.stringify(parsed))throw Error("CHAT_SKILL_APPROVAL_CHANGED");
        }
      }
      return {toolId:registered,key,consentHash:undefined,query:undefined,researchMode:undefined,locality:undefined,text:JSON.stringify({tool:registered,...(skillRequest?{query:skillRequest}:{}),result:parsed})};
    }
    if(skillResult!==undefined||skillGrant||skillQuery||skillFailure)throw Error("CHAT_TOOL_PROOF_INVALID");
    return {toolId:registered,key,...(consentHash?{consentHash}:{}),query,researchMode,locality,text:JSON.stringify(registered===approvedExternalTool?{tool:registered,requestRecorded:true}:{tool:registered,statuses:results})};
  }));
  if(decoded.length>maxChatToolReceipts&&!decoded.some(r=>"investigation" in r&&r.investigation))throw Error("CHAT_TOOL_CHAIN_LIMIT");
  return decoded;
}
/** Compatibility for callers expecting the original first receipt. */
export async function readChatToolContext(pool:AuthPool,userId:string,taskId:string,conversationId:string){
  return (await readChatToolContexts(pool,userId,taskId,conversationId,2))[0]??null;
}

/** Only a request receipt; it is not evidence that the external call occurred. */
export function externalRequestReceipt(userTaskId:string,conversationId:string,consentHash:string,query?:string,mode?:ResearchMode,locality?:string){
  return prefix+JSON.stringify(receipt.parse({version:1,toolId:approvedExternalTool,taskId:userTaskId,conversationId,rows:[],consentHash,...(query?{query}:{}),...(mode?{researchMode:mode}:{}),...(locality?{locality}:{})}));
}
export function investigationRequestReceipt(taskId:string,conversationId:string,id:InvestigationToolId,request:InvestigationRequest,repeatRejected=false){
  const check=parseInvestigationRequest(id,request.args);
  if(!check||request.kind!==check.kind)throw Error("CHAT_TOOL_PROOF_INVALID");
  return prefix+JSON.stringify(receipt.parse({version:1,toolId:id,taskId,conversationId,rows:[],investigation:check,...(repeatRejected?{repeatRejected:true}:{})}));
}
export const externalReadTool:BrainStepInput["tools"][number]={toolId:approvedExternalTool,schemaVersion,description:"Read the exact server-bound source: a public page, GitHub repository, Google document or other connected service. Use only if the current owner request needs this evidence; do not change the source.",schema:{type:"object",properties:{},required:[],additionalProperties:false}};

export const publicSearchReadTool:BrainStepInput["tools"][number]={toolId:approvedExternalTool,schemaVersion,description:"Look up current public facts; choose an evidence mode based on what the user needs.",schema:{type:"object",properties:{query:{type:"string",minLength:3,maxLength:240},researchMode:{type:"string",enum:researchMode.options,description:"INSPECT_PAGE when the current page itself matters; VERIFY_DETAILS when an exact detail needs corroboration; LOCATE_PLACES for actual local businesses, addresses or hours. Otherwise omit."},locality:{type:"string",maxLength:80,description:"For LOCATE_PLACES only: exact city, neighborhood or ZIP phrase literally in the approved query, not a guessed location."}},required:[],additionalProperties:false}};
