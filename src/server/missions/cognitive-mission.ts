import {productionFeature} from "../config/production-feature.js";
import {readPinnedChatModel,type PinnedChatModel} from "../../shared/contracts/chat-model-selection.js";
import {missionDraftHash,assembleMissionArtifactDrafts,verifiedMissionChildText as childText} from "./artifact-draft-source.js";
import {plannerOutput,planningCatalog,resolvePlanningPage,planCatalogPage,planSubplanSynthesis} from "./planner-tools.js";
import {missionTools,missionStepInput,artifactDraft,artifactChapterDraft,needsApproval,type MissionTool,type PreparedTool,type ContextFragment} from "./mission-tool-contract.js";
import {STEP_CONTEXT_BUDGET_BYTES,digestPayloadBudget,utf8Bytes,sliceUtf8,planContextSegments,fragmentLabel,digestInstruction,compactKeyList} from "./context-segments.js";
import {OBJECTIVE_FRAGMENT_KEY,OBJECTIVE_MAX_BYTES,objectiveText,objectivePromptText,isSegmentedObjective,planObjectiveSegments,missionPromptPrefix} from "./objective-text.js";
import {parseChapterOutline,isChapterOutlineShape,assembleArtifactChapters,planArtifactVolumes,ARTIFACT_ASSEMBLY_MAX_BYTES} from "./artifact-chapters.js";
import {missionApprovalHash,verifiedMissionToolText} from "./mission-tool-runtime.js";
import {createHash,randomUUID} from "node:crypto";
import {z} from "zod";
import type {AuthPool,AuthClient} from "../auth/identity.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";
import {REAUTH_WINDOW_MS} from "../auth/session.js";
import {appendConversationEvent,lockConversation} from "../chat/events.js";
import {chatReferences,ChatReferenceError,confirmChatReferences,readChatSourcePin} from "../chat/references.js";
import {openMissionSearchEvidence} from "../queue/approved-external-read.js";
import type {ChatMissionProposal} from "../chat/mission-intent.js";
import {commitInlineSegment} from "../chat/segments.js";
import {validateObjectivePlan,selectObjectiveSteps,type ObjectiveStep} from "./objective-plan.js";
import {missionNativeSkills,validMissionSkillGrant,executeMissionNativeSkill,verifyMissionNativeSkill} from "../skills/mission-native.js";

export const cognitiveMissionScope={objectiveExecutor:"COGNITIVE_MISSION_V1",effect:"NONE"} as const;
const scope=JSON.stringify(cognitiveMissionScope);
const uuid=z.string().uuid();
const requiredToolIndexes=z.array(z.number().int().nonnegative().safe()).min(1).max(32)
  .refine(items=>new Set(items).size===items.length);
const requiredText=z.array(z.string().trim().min(1).max(500)).min(1).max(16)
  .refine(items=>new Set(items).size===items.length);
export const freeMissionRequest=z.object({clientRequestId:uuid,projectId:uuid.optional(),title:z.string().trim().min(1).max(200),objective:objectiveText,
  criteria:z.array(z.string().trim().min(1).max(500)).min(1).max(16),approve:z.literal(true),
  maxRevisions:z.number().int().nonnegative().safe().optional(),deadlineAt:z.string().datetime().optional(),priority:z.number().int().min(1).max(5).default(3),tools:missionTools.optional(),nativeSkills:missionNativeSkills.optional(),requiredToolIndexes:requiredToolIndexes.optional(),requiredText:requiredText.optional()}).strict()
  .refine(data=>!data.requiredToolIndexes||data.requiredToolIndexes.every(index=>index<(data.tools?.length??0)));
export const chatMissionFilePin=z.object({id:uuid,versionId:uuid,version:z.number().int().positive(),sha256:z.string().regex(/^[a-f0-9]{64}$/),
  bytes:z.number().int().min(1).max(OBJECTIVE_MAX_BYTES)}).strict();
export type ChatMissionFilePin=z.infer<typeof chatMissionFilePin>;
export type ChatMissionFileSource={pin:ChatMissionFilePin;text:string};
const samePin=(a:ChatMissionFilePin|null,b:ChatMissionFilePin)=>!!a&&a.id===b.id&&a.versionId===b.versionId&&a.version===b.version&&a.sha256===b.sha256&&a.bytes===b.bytes;
const pinnedMissionModel=z.custom<PinnedChatModel>(value=>readPinnedChatModel(value)!==null);
const chatOrigin=z.object({taskId:uuid,messageId:uuid,version:z.number().int().positive(),
  sourceHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),file:chatMissionFilePin.optional(),
  objectiveHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),references:chatReferences.optional(),publicSearchHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),selectedModel:pinnedMissionModel.optional(),modelRouteVersion:z.string().max(128).optional()}).strict()
  .refine(v=>!!v.selectedModel===!!v.modelRouteVersion);
type ChatOrigin=z.infer<typeof chatOrigin>;
const missionSettings=z.object({chatOrigin:chatOrigin.optional(),criteria:z.array(z.string()).min(1).max(16),maxRevisions:z.number().int().nonnegative().safe().optional(),metCriteria:z.array(z.number().int().nonnegative()).optional(),inspectedPlanPages:z.array(z.number().int().positive()).optional(),dynamicTools:z.literal(true).optional(),revision:z.number().int().nonnegative(),tools:missionTools.optional(),nativeSkills:missionNativeSkills.optional(),requiredToolIndexes:requiredToolIndexes.optional(),requiredText:requiredText.optional()}).strict();
const verification=z.object({pass:z.boolean(),criteria:z.array(z.object({index:z.number().int().nonnegative(),met:z.boolean(),evidence:z.string().trim().min(1).max(500)}).strict()).min(1).max(16),
  gaps:z.array(z.string().trim().min(1).max(500)).max(16)}).strict();
const inputSchema=missionStepInput;
type GraphStep=ObjectiveStep&{instruction:string;tool?:MissionTool;contextFragments?:ContextFragment[]};
type Head={id:string;user_id:string;conversation_id:string;project_id:string|null;objective:string;acceptance:unknown;active_plan_version:number;version:number;fence:number;priority:number;status:string;deadline_at?:Date|null;cancel_requested_at:Date|null;pause_requested_at:Date|null};
type Step={id:string;step_key:string;kind:string;status:string;input_ref:string;output_ref:string|null;checkpoint_ref:string|null};
const hash=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
export const cognitiveMissionEnabled=(env:Record<string,string|undefined>=process.env)=>productionFeature(env,"AION_COGNITIVE_MISSIONS_ENABLED");
async function tx<T>(pool:AuthPool,fn:(db:AuthClient)=>Promise<T>){
  const db=await pool.connect();try{await db.query("BEGIN");const result=await fn(db);await db.query("COMMIT");return result;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
async function event(db:AuthClient,userId:string,taskId:string,from:string|null,to:string,reason:string,evidence:string|null){
  await db.query("INSERT INTO task_events(user_id,task_id,event_seq,event_type,from_status,to_status,actor_type,reason_code,evidence_ref) SELECT $1,$2,COALESCE(MAX(event_seq),0)+1,'MISSION_TRANSITION',$3,$4,'SYSTEM',$5,$6 FROM task_events WHERE user_id=$1 AND task_id=$2",[userId,taskId,from,to,reason,evidence]);
}
async function savePlan(db:AuthClient,h:Head,version:number,previous:string|null,steps:GraphStep[],carried:Map<string,Step>,reason:string){
  const graph=steps.map(({instruction:_,tool:__,contextFragments:___,...s})=>s),validated=validateObjectivePlan({schemaVersion:1,steps:graph});
  if(validated.kind!=="VALID")throw Error("COGNITIVE_MISSION_GRAPH_INVALID");
  const id=randomUUID(),criteria=missionSettings.parse(h.acceptance).criteria;
  await db.query("INSERT INTO plan_versions(id,user_id,task_id,version_no,previous_version_id,objective,expected_result,criteria,dependencies,constraints,hypotheses,strategy,alternatives,planned_steps,schema_version,estimated_cost_microusd,review_condition,reason) VALUES($1,$2,$3,$4,$5,$6,$6,$7::jsonb,$8::jsonb,'[\"no external effects\"]','[]','cognitive DAG','[]',$9::jsonb,1,0,'review evidence',$10)",[id,h.user_id,h.id,version,previous,h.objective,JSON.stringify(criteria),JSON.stringify(graph.map(s=>s.dependsOn)),JSON.stringify(graph),reason]);
  const ids=new Map<string,string>();
  for(const s of steps){
    const stepId=randomUUID(),old=carried.get(s.key);ids.set(s.key,stepId);
    await db.query("INSERT INTO steps(id,user_id,task_id,plan_version_id,step_key,kind,status,input_ref,output_ref,checkpoint_ref) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",[stepId,h.user_id,h.id,id,"v"+version+"_"+s.key,s.kind,old?"DONE":"READY",old?.input_ref??JSON.stringify({instruction:s.instruction,...(s.tool?{tool:s.tool}:{}),...(s.contextFragments?{contextFragments:s.contextFragments}:{})}),old?.output_ref??null,old?.checkpoint_ref??null]);
  }
  for(const s of steps)for(const dep of s.dependsOn)await db.query("INSERT INTO step_dependencies(user_id,task_id,step_id,depends_on_step_id) VALUES($1,$2,$3,$4)",[h.user_id,h.id,ids.get(s.key),ids.get(dep)]);
  return id;
}
export async function createCognitiveMission(pool:AuthPool,userId:string,raw:unknown){
  const data=freeMissionRequest.parse(raw),fingerprint=hash(JSON.stringify(data)),route="COGNITIVE_MISSION_V1";
  const {clientRequestId,projectId,title,objective,criteria,approve,maxRevisions,deadlineAt,priority,tools}=data;
  const legacyFingerprint=deadlineAt===undefined&&projectId===undefined&&data.nativeSkills===undefined&&data.requiredToolIndexes===undefined&&data.requiredText===undefined?hash(JSON.stringify({clientRequestId,title,objective,criteria,approve,maxRevisions:maxRevisions??1,priority,tools})):null;
  return tx(pool,async db=>{
    const {rows:[owner]}=await db.query("SELECT u.id FROM users u JOIN system_controls c ON c.user_id=u.id AND c.dispatch_enabled WHERE u.id=$1 AND u.status='ACTIVE' FOR SHARE OF u,c",[userId]);
    if(!owner)return null;
    await db.query("INSERT INTO conversations(user_id,kind) VALUES($1,'MAIN') ON CONFLICT(user_id) WHERE kind='MAIN' DO NOTHING",[userId]);
    const {rows:[c]}=await db.query<{id:string}>("SELECT id FROM conversations WHERE user_id=$1 AND kind='MAIN' FOR UPDATE",[userId]);
    if(!c)throw Error("MISSION_CONVERSATION_MISSING");
    const {rows:[prior]}=await db.query<{payload_hash:string;response_ref:string}>("SELECT payload_hash,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3",[userId,route,data.clientRequestId]);
    if(prior)return (prior.payload_hash===fingerprint||prior.payload_hash===legacyFingerprint)?prior.response_ref:null;
    if(projectId){
      // A project mission binds to one owned, ACTIVE project (same admission
      // discipline as project chat). Anything else is refused, never widened.
      const {rows:[project]}=await db.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE",[userId,projectId]);
      if(!project)return null;
    }
    if(data.nativeSkills?.length){
      for(const grant of data.nativeSkills)if(!await validMissionSkillGrant(db,userId,grant,projectId??null))return null;
    }
    const id=await insertCognitiveMission(db,userId,c.id,data);
    await db.query("INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,status,response_ref) VALUES($1,$2,$3,$4,'COMPLETE',$5)",[userId,route,data.clientRequestId,fingerprint,id]);
    await event(db,userId,id,null,"QUEUED","OWNER_APPROVED",null);
    return id;
  });
}
/** The session proof is created by chat HTTP from a real reauthentication,
 * never from provider output. Once admitted the mission may outlive it. */
export async function chatMissionSessionLive(db:Pick<AuthPool,"query">,userId:string,taskId:string,lock=false){
  const {rows}=await db.query(`
    SELECT s.id FROM tasks t JOIN sessions s ON s.id::text=t.acceptance->'chatMissionSession'->>'id'
      AND s.user_id=t.user_id AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    WHERE t.user_id=$1 AND t.id=$2 AND t.kind='CHAT' AND s.reauthenticated_at IS NOT NULL
      AND s.reauthenticated_at+($3::int * interval '1 millisecond')>clock_timestamp()
      AND to_timestamp((t.acceptance->'chatMissionSession'->>'expiresAt')::double precision/1000)>clock_timestamp()
    ${lock?"FOR SHARE OF s":""}`,[userId,taskId,REAUTH_WINDOW_MS]);
  return rows.length===1;
}
/** Verify source immediately before each step, including provider dispatch after a wake. */
export async function chatMissionOriginLive(db:Pick<AuthPool,"query">,userId:string,missionId:string){
  const {rows:[mission]}=await db.query<{conversation_id:string;project_id:string|null;objective:string;origin:unknown}>(`
    SELECT conversation_id,project_id,objective,acceptance->'chatOrigin' AS origin
    FROM tasks WHERE user_id=$1 AND id=$2 AND kind='MISSION' AND authorized_scope=$3::jsonb`,[userId,missionId,scope]);
  if(!mission)return false;
  if(mission.origin==null)return true; // Explicit/manual missions use their original grant path.
  const {messageId,version,sourceHash,publicSearchHash,taskId,file,objectiveHash}=chatOrigin.parse(mission.origin);
  if(publicSearchHash&&!await openMissionSearchEvidence(db,userId,taskId,publicSearchHash,true))return false;
  const {rows:[source]}=await db.query<{content_text:string|null;content_ref:string|null}>(`SELECT m.content_text,m.content_ref FROM messages m WHERE m.user_id=$1 AND m.id=$2
    AND m.conversation_id=$3 AND m.project_id IS NOT DISTINCT FROM $4::uuid AND m.version=$5
    AND m.role='USER' AND m.status='RECEIVED'
    AND NOT EXISTS(SELECT 1 FROM messages n WHERE n.user_id=m.user_id
      AND n.conversation_id=m.conversation_id AND n.revision_of_id=m.id AND n.role='USER') FOR SHARE OF m`,
    [userId,messageId,mission.conversation_id,mission.project_id,version]);
  if(!source)return false;
  if(file)return !publicSearchHash&&source.content_ref===file.id&&source.content_text===null&&
    file.sha256===sourceHash&&hash(mission.objective)===objectiveHash&&
    samePin(await readChatSourcePin(db,{userId,conversationId:mission.conversation_id,projectId:mission.project_id},file.id,OBJECTIVE_MAX_BYTES,true),file);
  if(source.content_ref!==null||source.content_text===null)return false;
  return sourceHash?hash(source.content_text)===sourceHash&&source.content_text.trim()===mission.objective:
    source.content_text===mission.objective;
}
/** Mount only the no-network source of precisely this enrolled mission.
 * undefined means no opted-in source; null means its proof is no longer usable. */
export async function chatMissionSearchEvidence(db:Pick<AuthPool,"query">,userId:string,missionId:string){
  const {rows:[root]}=await db.query<{origin:unknown}>(`
    SELECT acceptance->'chatOrigin' AS origin FROM tasks WHERE user_id=$1 AND id=$2
      AND kind='MISSION' AND authorized_scope=$3::jsonb AND project_id IS NULL`,[userId,missionId,scope]);
  if(root?.origin==null)return undefined;
  const origin=chatOrigin.parse(root.origin);
  return origin.publicSearchHash?openMissionSearchEvidence(db,userId,origin.taskId,origin.publicSearchHash):undefined;
}
/** Admission from the settled chat step. The caller holds the original
 * conversation lock; the mission and response commit together. */
export async function createChatCognitiveMission(db:AuthClient,scopeInput:{
  userId:string;conversationId:string;projectId:string|null;taskId:string;messageId:string;sourceHash:string;publicSearchHash?:string;
},proposal:ChatMissionProposal,fileSource?:ChatMissionFileSource){
  const {userId,conversationId,projectId,taskId,messageId,sourceHash,publicSearchHash}=scopeInput;
  if(!await chatMissionSessionLive(db,userId,taskId,true))return null;
  const {rows:[from]}=await db.query<{content_text:string|null;content_ref:string|null;version:number;references:unknown;model_selected?:boolean;selected_model?:unknown;model_route_version?:string|null}>(`
    SELECT m.content_text,m.content_ref,m.version,t.acceptance->'chatReferences' AS "references",t.acceptance ? 'selectedModel' AS model_selected,t.acceptance->'selectedModel' AS selected_model,t.acceptance->>'modelRouteVersion' AS model_route_version FROM tasks t
    JOIN messages m ON m.id=t.source_message_id AND m.user_id=t.user_id AND m.conversation_id=t.conversation_id
      AND m.project_id IS NOT DISTINCT FROM t.project_id
    JOIN users u ON u.id=t.user_id AND u.status='ACTIVE'
    JOIN system_controls c ON c.user_id=t.user_id AND c.dispatch_enabled
    WHERE t.user_id=$1 AND t.id=$2 AND t.conversation_id=$3 AND t.project_id IS NOT DISTINCT FROM $4::uuid
      AND t.kind='CHAT' AND t.root_task_id IS NULL AND t.result_ref IS NULL AND t.cancel_requested_at IS NULL
      AND t.pause_requested_at IS NULL AND NOT(t.acceptance ? 'revisionOfResponseId')
      AND NOT(t.acceptance ? 'documentMissionV1')
      AND m.id=$5 AND m.role='USER' AND m.status='RECEIVED'
      AND NOT EXISTS(SELECT 1 FROM messages n WHERE n.user_id=m.user_id AND n.conversation_id=m.conversation_id
        AND n.revision_of_id=m.id AND n.role='USER')
      FOR SHARE OF m,u`,
    [userId,taskId,conversationId,projectId,messageId]);
  if(!from)return null;
  const selectedModel=from.model_selected?readPinnedChatModel(from.selected_model):null;
  if(from.model_selected&&(!selectedModel||!from.model_route_version))return null;
  let original=from.content_text;
  if(fileSource){
    if(publicSearchHash||from.content_ref!==fileSource.pin.id||original!==null||fileSource.pin.sha256!==sourceHash||
      utf8Bytes(fileSource.text)!==fileSource.pin.bytes||hash(fileSource.text)!==sourceHash||
      !samePin(await readChatSourcePin(db,{userId,conversationId,projectId},fileSource.pin.id,OBJECTIVE_MAX_BYTES,true),fileSource.pin))return null;
    original=fileSource.text;
  }else if(from.content_ref!==null)return null;
  if(original===null||hash(original)!==sourceHash)return null;
  if(publicSearchHash&&(projectId||!await openMissionSearchEvidence(db,userId,taskId,publicSearchHash,true)))return null;
  const references=from.references==null?undefined:chatReferences.parse(from.references);
  if(references)try{await confirmChatReferences(db,{userId,conversationId,projectId},references,true);}
  catch(error){if(error instanceof ChatReferenceError)return null;throw error;}
  const tools=proposal.deliverables.map(d=>({kind:"artifact" as const,...d}));
  const data=freeMissionRequest.safeParse({clientRequestId:taskId,title:proposal.title,
    objective:original,criteria:proposal.criteria,approve:true,priority:3,...(projectId?{projectId}:{}),
    ...(tools.length?{tools,requiredToolIndexes:tools.map((_,i)=>i)}:{})});
  if(!data.success)return null;
  const origin=chatOrigin.parse({taskId,messageId,version:from.version,sourceHash,...(selectedModel?{selectedModel,modelRouteVersion:from.model_route_version}:{}),...(fileSource?{file:fileSource.pin,objectiveHash:hash(data.data.objective)}:{}),...(references?{references}:{}),...(publicSearchHash?{publicSearchHash}:{})});
  const id=await insertCognitiveMission(db,userId,conversationId,data.data,origin);
  await event(db,userId,id,null,"QUEUED","CHAT_INTENT_ACCEPTED",null);
  return id;
}
async function insertCognitiveMission(db:AuthClient,userId:string,conversationId:string,
  data:z.infer<typeof freeMissionRequest>,origin?:ChatOrigin){
  const {projectId}=data;
    const id=randomUUID(),settings={...(origin?{chatOrigin:origin}:{}),criteria:data.criteria,...(data.maxRevisions===undefined?{}:{maxRevisions:data.maxRevisions}),dynamicTools:true,revision:0,...(data.tools?{tools:data.tools}:{}),...(data.nativeSkills?{nativeSkills:data.nativeSkills}:{}),
      ...(data.requiredToolIndexes?{requiredToolIndexes:data.requiredToolIndexes}:{}),...(data.requiredText?{requiredText:data.requiredText}:{})};
    await db.query("INSERT INTO tasks(id,user_id,conversation_id,kind,title,objective,acceptance,authorized_scope,status,priority,active_plan_version,eligible_wait_since,deadline_at,project_id,source_message_id) VALUES($1,$2,$3,'MISSION',$4,$5,$6::jsonb,$7::jsonb,'QUEUED',$8,1,clock_timestamp(),$9,$10,$11)",[id,userId,conversationId,data.title,data.objective,JSON.stringify(settings),scope,data.priority,data.deadlineAt??null,projectId??null,origin?.messageId??null]);
    const h:Head={id,user_id:userId,conversation_id:conversationId,project_id:projectId??null,objective:data.objective,acceptance:settings,active_plan_version:1,version:1,fence:0,priority:data.priority,status:"QUEUED",cancel_requested_at:null,pause_requested_at:null};
    const planStep:GraphStep={key:"plan",kind:"COGNITIVE",dependsOn:[],instruction:"Return only JSON {\"steps\":[{\"key\":\"work_example\",\"instruction\":\"specific cognitive work\",\"dependsOn\":[]}]}. Plan the objective into a dependency DAG of feasible text/analysis steps. Use work_ keys, no external actions, no claims of execution. Do not include synthesis or verification; runtime adds those. Return a complete JSON page within one response. Set hasMore to true if another planning page is needed; otherwise false. "+plannerToolPrompt(data.tools??[])+(data.requiredToolIndexes?
      " Required owner-declared effect handles in the completed plan: "+data.requiredToolIndexes.map(n=>"work_tool_"+n).join(", ")+". Plan only by those exact registered handles; never invent an effect.":"")};
    let initialSteps:GraphStep[]=[planStep];
    if(isSegmentedObjective(data.objective)){
      // AION-001: an objective beyond the inline quota is covered by
      // byte-exact segment digests (objseg steps over the reserved
      // $objective fragments) and the planner consumes the digests. The
      // pass budget is computed against the mounted digest prompt —
      // reference included, with an over-estimated segment count so the
      // budgeted prefix is never shorter than the final one.
      const budget=digestPayloadBudget(missionPromptPrefix(id,"objseg_9007199254740991",objectivePromptText(data.objective,999),data.criteria,digestInstruction(OBJECTIVE_FRAGMENT_KEY)));
      const passes=planObjectiveSegments(data.objective,budget);
      const segmentKeys=passes.map((_,i)=>"objseg_"+(i+1));
      initialSteps=[...passes.map((pass,i):GraphStep=>({key:segmentKeys[i]!,kind:"COGNITIVE",dependsOn:[],instruction:digestInstruction(OBJECTIVE_FRAGMENT_KEY),contextFragments:pass.fragments})),
        {...planStep,dependsOn:segmentKeys,instruction:planStep.instruction+" The objective itself is supplied in full as "+passes.length+" ordered segment digests in the dependency outputs; plan against that text exactly."}];
    }
    if(data.nativeSkills?.length){
      const skillSteps:GraphStep[]=data.nativeSkills.map((grant,i)=>({key:"native_skill_"+i,kind:"DETERMINISTIC",priority:5,dependsOn:[],instruction:"Read approved native skill "+grant.skillId}));
      initialSteps=[...skillSteps,...initialSteps.map(step=>step.key==="plan"?{...step,dependsOn:[...step.dependsOn,...skillSteps.map(x=>x.key)]}:step)];
    }
    await savePlan(db,h,1,null,initialSteps,new Map(),origin?"CHAT_INTENT_ACCEPTED":"OWNER_APPROVED");

  return id;
}
function key(version:number,s:Step){const prefix="v"+version+"_";if(!s.step_key.startsWith(prefix))throw Error("MISSION_STEP_SCOPE");return s.step_key.slice(prefix.length);}
async function stepText(db:AuthClient,h:Head,s:Step){
  const input=inputSchema.parse(JSON.parse(s.input_ref));
  if(!s.output_ref||s.status!=="DONE")throw Error("MISSION_DEPENDENCY_MISSING");
  if(s.kind==="TOOL")return verifiedMissionToolText(db,h.user_id,h.id,s.output_ref);
  if(s.kind==="DETERMINISTIC"){
    const index=/^native_skill_(\d+)$/.exec(key(h.active_plan_version,s));
    const grant=index&&missionSettings.parse(h.acceptance).nativeSkills?.[Number(index[1])];
    if(!grant||s.output_ref!==s.checkpoint_ref)throw Error("MISSION_NATIVE_SKILL_SCOPE");
    const {rows:[row]}=await db.query<{manifest_ref:string}>(`
      SELECT c.manifest_ref FROM checkpoints c JOIN steps original ON original.id=c.step_id AND original.user_id=c.user_id
        AND original.task_id=c.task_id AND original.kind='DETERMINISTIC'
      WHERE c.id=$1 AND c.user_id=$2 AND c.task_id=$3 AND original.step_key ~ $4
        AND original.status='DONE' AND original.output_ref=c.id::text
    `,[s.output_ref,h.user_id,h.id,"^v[0-9]+_native_skill_"+Number(index[1])+"$"]);
    if(!row)throw Error("MISSION_NATIVE_SKILL_CHECKPOINT_MISSING");
    return verifyMissionNativeSkill(db,h.user_id,grant,JSON.parse(row.manifest_ref),{taskId:h.id,conversationId:h.conversation_id,projectId:h.project_id});
  }
  if(!input.childId)throw Error("MISSION_DEPENDENCY_MISSING");
  return childText(db,h,input.childId,s.output_ref);
}
function plannerToolPrompt(tools:readonly MissionTool[],usedHandles:ReadonlySet<string>=new Set()){
  return "You may propose an authorized tool between cognitive steps by using an exact catalog handle {key,toolId,schemaVersion,dependsOn} with no arguments. For PDF or DOCX only, you may opt into ordered independent sections with draftParts:true on a tool that depends on 2–8 section work steps. Use each handle at most once and only when useful. The runtime verifies arguments and owner approvals. Catalog: "+JSON.stringify(planningCatalog(tools).filter(entry=>!usedHandles.has(entry.key)));
}
function jsonOnly(s:string){return JSON.parse(s.trim()) as unknown;}
async function enqueueChild(db:AuthClient,h:Head,s:Step,prompt:string){
  if(Buffer.byteLength(prompt,"utf8")>STEP_CONTEXT_BUDGET_BYTES)throw Error("MISSION_CONTEXT_LIMIT");
  const child=randomUUID(),clientMessageId=randomUUID(),fingerprint=hash(prompt);
  const {rows:[m]}=await db.query<{id:string;seq:number}>("INSERT INTO messages(user_id,conversation_id,client_message_id,role,content_text,project_id,status,seq) SELECT $1,$2,$3,'USER',$4,$5,'RECEIVED',COALESCE(MAX(seq),0)+1 FROM messages WHERE user_id=$1 AND conversation_id=$2 RETURNING id,seq",[h.user_id,h.conversation_id,clientMessageId,prompt,h.project_id]);
  if(!m)throw Error("MISSION_SOURCE_MISSING");
  const origin=missionSettings.parse(h.acceptance).chatOrigin;
  const acceptance={schemaVersion:1,conversationId:h.conversation_id,throughSeq:m.seq,historyBeforeSeq:1,missionStepId:s.id,
    ...(origin?{chatMissionInternal:true}:{}),...(origin?.selectedModel?{selectedModel:origin.selectedModel,modelRouteVersion:origin.modelRouteVersion}:{}),...(origin?.references?{chatReferences:origin.references}:{})};
  await db.query("INSERT INTO tasks(id,user_id,conversation_id,parent_task_id,root_task_id,kind,title,objective,acceptance,authorized_scope,status,priority,source_message_id,request_hash,project_id) VALUES($1,$2,$3,$4,$4,'CHAT','Cognitive mission step','Answer approved mission step',$5::jsonb,$6::jsonb,'QUEUED',$7,$8,$9,$10)",[child,h.user_id,h.conversation_id,h.id,JSON.stringify(acceptance),JSON.stringify({kind:"COGNITIVE_MISSION_STEP_V1",missionId:h.id,stepId:s.id}),h.priority,m.id,fingerprint,h.project_id]);
  await db.query("UPDATE steps SET status='RUNNING',input_ref=$3,version=version+1 WHERE user_id=$1 AND id=$2 AND status='READY'",[h.user_id,s.id,JSON.stringify({...inputSchema.parse(JSON.parse(s.input_ref)),childId:child})]);
  await db.query("INSERT INTO outbox(user_id,event_type,aggregate_id,event_key,payload) VALUES($1,'CHAT_ACCEPTED',$2,$3,$4::jsonb)",[h.user_id,child,"CHAT_ACCEPTED:"+child,JSON.stringify({taskId:child,messageId:m.id,conversationId:h.conversation_id,seq:m.seq,status:"QUEUED"})]);
  await appendConversationEvent(db,{userId:h.user_id,conversationId:h.conversation_id,eventType:"MESSAGE_RECEIVED",entityId:m.id,entityVersion:1});
  await appendConversationEvent(db,{userId:h.user_id,conversationId:h.conversation_id,eventType:"TASK_QUEUED",entityId:child,entityVersion:1});
}
export async function advanceCognitiveMission(pool:AuthPool,ownerSub:string,taskId:string){
  return tx(pool,async db=>{
    const {rows:[owner]}=await db.query<{id:string}>("SELECT u.id FROM users u JOIN system_controls c ON c.user_id=u.id AND c.dispatch_enabled WHERE u.google_issuer=$1 AND u.google_sub=$2 AND u.status='ACTIVE' FOR UPDATE OF c",[GOOGLE_ISSUER,ownerSub]);
    if(!owner)return false;
    const {rows:[candidate]}=await db.query<{conversation_id:string}>("SELECT conversation_id FROM tasks WHERE user_id=$1 AND id=$2 AND kind='MISSION' AND authorized_scope=$3::jsonb AND status='QUEUED'",[owner.id,taskId,scope]);
    if(!candidate||!await lockConversation(db,owner.id,candidate.conversation_id))return false;
    const {rows:[h]}=await db.query<Head>("SELECT id,user_id,conversation_id,project_id,objective,acceptance,active_plan_version,version,fence,priority,status,deadline_at,cancel_requested_at,pause_requested_at FROM tasks WHERE user_id=$1 AND id=$2 AND kind='MISSION' AND authorized_scope=$3::jsonb AND status='QUEUED' AND cancel_requested_at IS NULL FOR UPDATE",[owner.id,taskId,scope]);
    if(!h)return false;
    if(h.project_id&&!h.pause_requested_at){
      const {rows:[project]}=await db.query("SELECT id FROM projects WHERE user_id=$1 AND id=$2 AND status='ACTIVE' FOR SHARE",[h.user_id,h.project_id]);
      if(!project){
        const {rows:[updated]}=await db.query<{version:number}>("UPDATE tasks SET status='BLOCKED',reason_code='MISSION_PROJECT_UNAVAILABLE',version=version+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2 RETURNING version",[h.user_id,h.id]);
        if(!updated)throw Error("MISSION_UPDATE_MISSING");
        await event(db,h.user_id,h.id,h.status,"BLOCKED","MISSION_PROJECT_UNAVAILABLE",null);
        if(missionSettings.parse(h.acceptance).chatOrigin)await appendConversationEvent(db,{userId:h.user_id,
          conversationId:h.conversation_id,eventType:"TASK_MISSION_UPDATED",entityId:h.id,entityVersion:updated.version});
        return true;
      }
    }
    const settings=missionSettings.parse(h.acceptance),version=h.active_plan_version;
    const {rows:[p]}=await db.query<{id:string;planned_steps:unknown}>("SELECT id,planned_steps FROM plan_versions WHERE user_id=$1 AND task_id=$2 AND version_no=$3",[h.user_id,h.id,version]);
    if(!p)throw Error("MISSION_PLAN_MISSING");
    const validated=validateObjectivePlan({schemaVersion:1,steps:p.planned_steps});if(validated.kind!=="VALID")throw Error("MISSION_PLAN_INVALID");
    const {rows:steps}=await db.query<Step>("SELECT id,step_key,kind,status,input_ref,output_ref,checkpoint_ref FROM steps WHERE user_id=$1 AND task_id=$2 AND plan_version_id=$3 FOR UPDATE",[h.user_id,h.id,p.id]);
    const byKey=new Map(steps.map(s=>[key(version,s),s]));
    if(byKey.size!==validated.plan.steps.length||validated.plan.steps.some(s=>byKey.get(s.key)?.kind!==s.kind))throw Error("MISSION_GRAPH_SCOPE");
    const origin=settings.chatOrigin;
    const finish=async(status:string,reason:string,evidence:string|null=null)=>{
      const {rows:[updated]}=await db.query<{version:number}>("UPDATE tasks SET status=$3,reason_code=$4,result_ref=COALESCE($5,result_ref),last_served_at=clock_timestamp(),version=version+1,fence=fence+1,updated_at=clock_timestamp() WHERE user_id=$1 AND id=$2 RETURNING version",[h.user_id,h.id,status,reason,evidence]);
      if(!updated)throw Error("MISSION_UPDATE_MISSING");
      await event(db,h.user_id,h.id,h.status,status,reason,evidence);
      if(origin)await appendConversationEvent(db,{userId:h.user_id,conversationId:h.conversation_id,
        eventType:"TASK_MISSION_UPDATED",entityId:h.id,entityVersion:updated.version});
      return true;
    };
    if(origin&&!h.pause_requested_at){
      if(!await chatMissionOriginLive(db,h.user_id,h.id))return finish("BLOCKED","MISSION_CHAT_SOURCE_CHANGED");
      if(origin.references)try{
        await confirmChatReferences(db,{userId:h.user_id,projectId:h.project_id,conversationId:h.conversation_id},origin.references,true);
      }catch{return finish("BLOCKED","MISSION_CHAT_SOURCE_CHANGED");}
    }
    const pauseIfDrained=async(evidence:string|null=null)=>{
      const {rows:[active]}=await db.query(`
        SELECT 1 FROM tasks t WHERE t.user_id=$1 AND (t.id=$2 OR t.root_task_id=$2)
          AND (t.lease_until>clock_timestamp() OR EXISTS(
            SELECT 1 FROM operations o WHERE o.user_id=t.user_id AND o.task_id=t.id AND o.status IN ('DISPATCHING','UNCERTAIN')
          )) LIMIT 1`,[h.user_id,h.id]);
      return active?false:finish("PAUSED","OWNER_PAUSED_QUEUED",evidence);
    };
    // Check pinned approvals before any later child is enqueued; a digest
    // of a revoked grant cannot bypass the original receipt check.
    for(const grant of h.pause_requested_at?[]:settings.nativeSkills??[]){
      if(!await validMissionSkillGrant(db,h.user_id,grant,h.project_id))return finish("BLOCKED","MISSION_NATIVE_SKILL_REVOKED");
    }
    for(const prior of h.pause_requested_at?[]:steps.filter(s=>s.kind==="DETERMINISTIC"&&s.status==="DONE")){
      try{await stepText(db,h,prior);}catch{return finish("BLOCKED","MISSION_NATIVE_SKILL_RECEIPT_INVALID");}
    }
    const expired=!!h.deadline_at&&h.deadline_at.getTime()<=Date.now();
    const waitingTool=steps.find(s=>s.kind==="TOOL"&&s.status==="WAITING");
    if(!h.pause_requested_at&&waitingTool){
      if(!expired)return false; // shared dispatcher owns prepared effects
      // Only abandon a preparation that never acquired an operation. Any
      // uncertain effect stays under the existing reconciliation protocol.
      const {rows:[abandoned]}=await db.query(`
        UPDATE steps s SET status='FAILED',version=version+1
        WHERE s.user_id=$1 AND s.task_id=$2 AND s.id=$3 AND s.status='WAITING'
          AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.user_id=s.user_id AND o.task_id=s.task_id AND o.step_id=s.id)
        RETURNING s.id`,[h.user_id,h.id,waitingTool.id]);
      return abandoned?finish("PARTIAL","MISSION_DEADLINE_REACHED"):false;
    }
    const running=steps.filter(s=>s.status==="RUNNING");
    if(running.length>1)throw Error("MISSION_CONCURRENT_STEPS");
    if(running[0]){
      const s=running[0],input=inputSchema.parse(JSON.parse(s.input_ref));
      if(s.kind==="TOOL")return false; // A provider operation must drain through its own recovery.
      if(!input.childId)throw Error("MISSION_CHILD_MISSING");
      const {rows:[child]}=await db.query<{status:string;result_ref:string|null}>("SELECT status,result_ref FROM tasks WHERE user_id=$1 AND id=$2 AND root_task_id=$3 AND parent_task_id=$3 AND kind='CHAT' AND authorized_scope=jsonb_build_object('kind','COGNITIVE_MISSION_STEP_V1','missionId',$3::text,'stepId',$4::text)",[h.user_id,input.childId,h.id,s.id]);
      if(!child)throw Error("MISSION_CHILD_SCOPE");
      if(expired&&!h.pause_requested_at&&child.status==="QUEUED"){
        // A queued child with no recorded operation is safe to cancel.
        // The conversation/root locks serialize this with child admission.
        const {rows:[stopped]}=await db.query<{version:number}>(`
          UPDATE tasks t SET status='CANCELLED',reason_code='MISSION_DEADLINE_BEFORE_DISPATCH',
            version=version+1,fence=fence+1,updated_at=clock_timestamp()
          WHERE t.user_id=$1 AND t.id=$2 AND t.root_task_id=$3 AND t.parent_task_id=$3
            AND t.status='QUEUED' AND t.lease_owner IS NULL
            AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.user_id=t.user_id AND o.task_id=t.id)
          RETURNING t.version`,[h.user_id,input.childId,h.id]);
        if(!stopped)return false;
        await event(db,h.user_id,input.childId,"QUEUED","CANCELLED","MISSION_DEADLINE_BEFORE_DISPATCH",null);
        await appendConversationEvent(db,{userId:h.user_id,conversationId:h.conversation_id,eventType:"TASK_RECOVERED",entityId:input.childId,entityVersion:stopped.version});
        await db.query("UPDATE steps SET status='FAILED',version=version+1 WHERE user_id=$1 AND id=$2",[h.user_id,s.id]);
        return finish("PARTIAL","MISSION_DEADLINE_REACHED");
      }
      if(!["COMPLETED","PARTIAL","BLOCKED","FAILED","CANCELLED"].includes(child.status))return false;
      if(child.status!=="COMPLETED"||!child.result_ref){
        if(h.pause_requested_at)return pauseIfDrained(child.result_ref);
        await db.query("UPDATE steps SET status='FAILED',version=version+1 WHERE user_id=$1 AND id=$2",[h.user_id,s.id]);
        return finish("PARTIAL","MISSION_CHILD_REVIEW",child.result_ref);
      }
      let output:string;
      try{output=await childText(db,h,input.childId,child.result_ref);}catch{return finish("BLOCKED","MISSION_EVIDENCE_INVALID");}
      const k=key(version,s),checkpoint=randomUUID();
      await db.query("INSERT INTO checkpoints(id,user_id,task_id,step_id,plan_version_id,fence,checkpoint_no,manifest_ref) VALUES($1,$2,$3,$4,$5,$6,1,$7)",[checkpoint,h.user_id,h.id,s.id,p.id,h.fence+1,JSON.stringify({childId:input.childId,messageId:child.result_ref,sha256:hash(output),bytes:utf8Bytes(output)})]);
      await db.query("UPDATE steps SET status='DONE',output_ref=$3,checkpoint_ref=$4,version=version+1 WHERE user_id=$1 AND id=$2",[h.user_id,s.id,child.result_ref,checkpoint]);
      if(h.pause_requested_at)return pauseIfDrained(child.result_ref);
      if(s.kind!=="VERIFY"&&h.deadline_at&&h.deadline_at.getTime()<=Date.now())
        return finish("PARTIAL","MISSION_DEADLINE_REACHED",child.result_ref);
      s.status="DONE";s.output_ref=child.result_ref;s.checkpoint_ref=checkpoint;
      const carried=new Map(steps.filter(x=>x.status==="DONE").map(x=>[key(version,x),x]));
      const existing:GraphStep[]=validated.plan.steps.map(x=>{const input=inputSchema.parse(JSON.parse(byKey.get(x.key)!.input_ref));return {...x,instruction:input.instruction,...(input.tool?{tool:input.tool}:{}),...(input.contextFragments?{contextFragments:input.contextFragments}:{})};});
      const replan=async(next:GraphStep[],revision:number,reason:string,metCriteria=settings.metCriteria,inspectedPlanPages=settings.inspectedPlanPages)=>{
        const graph=next.map(({instruction:_,tool:__,contextFragments:___,...node})=>node);
        if(Buffer.byteLength(JSON.stringify(next),"utf8")>2_000_000||validateObjectivePlan({schemaVersion:1,steps:graph}).kind!=="VALID")return finish("PARTIAL","MISSION_PLAN_GRAPH_REVIEW",child.result_ref);
        // Every carried row has a verified child receipt. No completed work is rerun.
        await savePlan(db,h,version+1,p.id,next,carried,reason);
        await db.query("UPDATE tasks SET active_plan_version=$3,acceptance=$4::jsonb WHERE user_id=$1 AND id=$2",[h.user_id,h.id,version+1,JSON.stringify({...settings,revision,metCriteria,inspectedPlanPages})]);
        return finish("QUEUED",reason);
      };
      const draftFor=existing.find(x=>x.kind==="TOOL"&&x.dependsOn.length===1&&x.dependsOn[0]===k);
      if(draftFor?.tool?.kind==="artifact"){
        const outline=parseChapterOutline(draftFor.tool.format,output);
        if(outline){
          // AION-001 chaptered drafts: the draft step answered with a
          // chapter outline instead of content. Replan into one cognitive
          // step per chapter — each chapter step sees the draft's own
          // dependencies (the research), its output stays preserved as a
          // checkpointed original, and the artifact step then depends on
          // the chapters in order and assembles them deterministically
          // with a hash manifest (artifact-chapters.ts).
          const draftStep=existing.find(x=>x.key===k)!;
          const chapterKeys=outline.titles.map((_,i)=>k+"_ch_"+(i+1));
          const chapterSteps:GraphStep[]=outline.titles.map((title,i)=>({key:chapterKeys[i]!,kind:"COGNITIVE",priority:5,dependsOn:[...draftStep.dependsOn],instruction:artifactChapterDraft(draftFor.tool as Extract<MissionTool,{kind:"artifact"}>,i,outline.titles.length,title)}));
          const next=existing.map(x=>x.key===draftFor.key?{...x,dependsOn:chapterKeys}:x);
          return replan([...next,...chapterSteps],settings.revision,"MISSION_ARTIFACT_CHAPTERS_PLANNED");
        }
      }
      if(k==="plan"||/^plan_page_[0-9]+$/.test(k)){
        let planned:z.infer<typeof plannerOutput>;
        try{planned=plannerOutput.parse(jsonOnly(output));}catch{return finish("PARTIAL","MISSION_PLAN_REVIEW",child.result_ref);}
        const priorWork=existing.filter(x=>x.key.startsWith("work_"));
        const pageKey="plan_page_"+(version+1);
        const fits=(instruction:string)=>utf8Bytes(missionPromptPrefix(h.id,pageKey,
          objectivePromptText(h.objective,existing.filter(s=>/^objseg_[0-9]+$/.test(s.key)).length),
          settings.criteria,instruction))+2<=STEP_CONTEXT_BUDGET_BYTES;
        const renderCatalog=(catalogWork:GraphStep[],page:number)=>{
          const catalog=planCatalogPage(catalogWork,page);
          if(!catalog)return null;
          const prefix="Continue the existing DAG. Catalog page "+catalog.page+" of "+catalog.pages+" ("+catalog.total+
            " work nodes). The full index is available across pages. Return either JSON {inspectPage:<page number>} to read another page, or {steps:[{key,instruction,dependsOn}],hasMore:boolean} to add new work. Never redefine a key or guess a dependency. Use distinct work_ keys; the runtime validates all references against the entire persisted DAG. "+
            (settings.dynamicTools?plannerToolPrompt(settings.tools??[],new Set(catalogWork.filter(x=>x.kind==="TOOL").map(x=>x.key))):"");
          const full=prefix+" Catalog entries (descriptions are excerpts): "+JSON.stringify(catalog.items);
          if(fits(full))return full;
          const compact=prefix+" Exact keys on this page: "+compactKeyList(catalog.items.map(x=>x.key));
          return fits(compact)?compact:null;
        };
        if("inspectPage" in planned){
          if(!priorWork.length)return finish("PARTIAL","MISSION_PLAN_CATALOG_EMPTY",child.result_ref);
          const inspected=settings.inspectedPlanPages??[];
          if(inspected.includes(planned.inspectPage))return finish("PARTIAL","MISSION_PLAN_CATALOG_NO_PROGRESS",child.result_ref);
          const instruction=renderCatalog(priorWork,planned.inspectPage);
          if(!instruction)return finish("PARTIAL","MISSION_PLAN_CATALOG_INVALID",child.result_ref);
          return replan([...existing,{key:pageKey,kind:"COGNITIVE",priority:5,dependsOn:[k],instruction}],
            settings.revision,"MISSION_PLAN_CATALOG_PAGE",settings.metCriteria,[...inspected,planned.inspectPage]);
        }
        const work=resolvePlanningPage(planned.steps,settings.tools??[],k,settings.dynamicTools===true);
        if(!work)return finish("PARTIAL","MISSION_PLANNED_TOOL_DENIED",child.result_ref);
        const usedHandles=new Set(priorWork.filter(x=>x.kind==="TOOL").map(x=>x.key));
        if(work.some(x=>x.kind==="TOOL"&&usedHandles.has(x.key)))
          return finish("PARTIAL","MISSION_PLANNED_TOOL_REUSED",child.result_ref);
        if(k!=="plan"){
          const stepSignature=(x:GraphStep)=>JSON.stringify([x.kind,
            // Slots are immutable owner-provided tool requests. Equal prose
            // and dependencies do not make different slots the same action.
            x.kind==="TOOL"?x.key:x.instruction.trim().replace(/\s+/g," ").toLowerCase(),
            x.dependsOn.filter(d=>d.startsWith("work_")).slice().sort()]);
          const prior=new Set(priorWork.map(stepSignature));
          if(work.every(x=>prior.has(stepSignature(x))))return finish("PARTIAL","MISSION_NO_PLAN_PROGRESS",child.result_ref);
        }
        // Reuse the exact prior graph. Model-generated pages cannot redefine
        // existing keys or reference a missing key. Do not discard a good
        // checkpoint because the planner repeated an already-known key.
        const known=new Set(existing.map(x=>x.key));
        if(work.some(x=>known.has(x.key)))return finish("PARTIAL","MISSION_PLAN_DUPLICATE_KEY",child.result_ref);
        const allWork=[...priorWork,...work];
        const workKeys=allWork.filter(x=>x.key.startsWith("work_")).map(x=>x.key);
        if(planned.hasMore){
          // The full durable key index can be read on demand. Start at the
          // newest page, rather than silently dropping all older keys.
          const pages=planCatalogPage(allWork,1)!.pages;
          const instruction=renderCatalog(allWork,pages);
          if(!instruction)return finish("PARTIAL","MISSION_PLAN_CONTEXT_LIMIT",child.result_ref);
          return replan([...existing,...work,{key:pageKey,kind:"COGNITIVE",priority:5,dependsOn:[k],instruction}],settings.revision,"MISSION_PLAN_PAGE_CONFIRMED",settings.metCriteria,[pages]);
        }
        const extras:GraphStep[]=[],effectKeys:string[]=allWork.filter(x=>x.kind==="TOOL").map(x=>x.key);
        for(const [i,tool] of (settings.dynamicTools?[]:settings.tools??[]).entries()){
          const k="tool_"+i,previous=effectKeys.at(-1);
          const deps=previous?[...workKeys,previous]:workKeys.slice();
          if(tool.kind==="artifact"){
            const draft="draft_"+i;
            extras.push({key:draft,kind:"COGNITIVE",dependsOn:deps,instruction:artifactDraft(tool)});
            extras.push({key:k,kind:"TOOL",dependsOn:[draft],instruction:"Render approved private artifact",tool});
          }else extras.push({key:k,kind:"TOOL",dependsOn:deps,instruction:"Execute exactly approved "+tool.kind,tool});
          effectKeys.push(k);
        }
        if(settings.requiredToolIndexes?.some(index=>!effectKeys.includes("work_tool_"+index)))
          return finish("PARTIAL","MISSION_REQUIRED_TOOL_NOT_PLANNED",child.result_ref);
        const subplans=planSubplanSynthesis([...new Set([...workKeys,...effectKeys])]);
        const graph:GraphStep[]=[...existing,...work,...extras,...subplans.steps,
          {key:"synthesize",kind:"COGNITIVE",dependsOn:subplans.roots,instruction:"Produce the final deliverable using the dependency outputs. Include only confirmed tool receipts, identify generated artifact IDs, separate evidence and unresolved gaps."+(
            settings.requiredText?" Include the owner-required exact literals in the text only where the information is supported: "+JSON.stringify(settings.requiredText):"")},
          {key:"verify",kind:"VERIFY",dependsOn:["synthesize",...effectKeys],instruction:"Review the deliverable against every criterion. Return only JSON {\"pass\":true,\"criteria\":[{\"index\":0,\"met\":true,\"evidence\":\"quote or precise supporting observation\"}],\"gaps\":[]}. Include each zero-based criterion once. Do not claim external facts are verified."}];
        if(validateObjectivePlan({schemaVersion:1,steps:graph.map(({instruction:_,tool:__,contextFragments:___,...x})=>x)}).kind!=="VALID")return finish("PARTIAL","MISSION_PLAN_GRAPH_REVIEW",child.result_ref);
        return replan(graph,settings.revision,"MISSION_PLAN_ACCEPTED");
      }
      if(s.kind==="VERIFY"){
        let review:z.infer<typeof verification>;
        try{review=verification.parse(jsonOnly(output));}catch{return finish("PARTIAL","MISSION_VERIFIER_REVIEW",child.result_ref);}
        if(review.criteria.length!==settings.criteria.length||new Set(review.criteria.map(x=>x.index)).size!==settings.criteria.length||review.criteria.some(x=>x.index>=settings.criteria.length))return finish("PARTIAL","MISSION_VERIFIER_SCOPE",child.result_ref);
        const finalKey=settings.revision===0?"synthesize":"revision_"+settings.revision;
        const deliverable=byKey.get(finalKey);
        if(!deliverable?.output_ref)throw Error("MISSION_DELIVERABLE_MISSING");
        if(review.pass&&review.criteria.every(x=>x.met)&&!review.gaps.length){
          // Reopen the actual deliverable and every original effect receipt;
          // a model review or compressed dependency is not execution evidence.
          try{
            const final=await stepText(db,h,deliverable);
            if(settings.requiredText?.some(literal=>!final.includes(literal)))
              return finish("PARTIAL","MISSION_REQUIRED_TEXT_UNPROVEN",deliverable.output_ref);
            for(const index of settings.requiredToolIndexes??[]){
              const originalKey="work_tool_"+index,expected=settings.tools?.[index],direct=byKey.get(originalKey);
              if(!expected)return finish("BLOCKED","MISSION_COMPLETION_EVIDENCE_INVALID",deliverable.output_ref);
              if(direct){
                if(direct.kind!=="TOOL"||JSON.stringify(inputSchema.parse(JSON.parse(direct.input_ref)).tool)!==JSON.stringify(expected))
                  return finish("BLOCKED","MISSION_COMPLETION_EVIDENCE_INVALID",deliverable.output_ref);
                continue;
              }
              if(expected.kind!=="artifact")return finish("PARTIAL","MISSION_REQUIRED_TOOL_UNPROVEN",deliverable.output_ref);
              const stem="avx_"+hash(originalKey).slice(0,24)+"_";
              const volumes=steps.filter(step=>key(version,step).startsWith(stem)).sort((a,b)=>a.step_key.localeCompare(b.step_key));
              if(volumes.length<2||volumes.some((step,i)=>{
                const spec=inputSchema.parse(JSON.parse(step.input_ref)).tool;
                const suffix="."+expected.format,hasSuffix=expected.name.toLowerCase().endsWith(suffix);
                const originalName=hasSuffix?expected.name.slice(0,-suffix.length):expected.name;
                const label=" — Volume "+(i+1)+" de "+volumes.length;
                const expectedName=originalName.slice(0,120-label.length-(hasSuffix?suffix.length:0)).replace(/[\uD800-\uDBFF]$/,"")+label+(hasSuffix?suffix:"");
                return step.kind!=="TOOL"||key(version,step)!==stem+String(i+1).padStart(2,"0")||
                  JSON.stringify(spec)!==JSON.stringify({...expected,name:expectedName});
              }))return finish("PARTIAL","MISSION_REQUIRED_TOOL_UNPROVEN",deliverable.output_ref);
            }
            for(const effect of steps.filter(x=>x.kind==="TOOL"||x.kind==="DETERMINISTIC"))await stepText(db,h,effect);
          }catch{return finish("BLOCKED","MISSION_COMPLETION_EVIDENCE_INVALID",deliverable.output_ref);}
          if(origin)await projectChatMissionResult(db,h,origin,await stepText(db,h,deliverable));
          return finish("COMPLETED","MISSION_COGNITIVE_REVIEW_PASSED",deliverable.output_ref);
        }
        if(settings.revision>=Math.min(settings.maxRevisions??settings.criteria.length,settings.criteria.length))return finish("PARTIAL","MISSION_CRITERIA_UNMET",deliverable.output_ref);
        const metCriteria=review.criteria.filter(x=>x.met).map(x=>x.index);
        if(settings.metCriteria&&(!settings.metCriteria.every(index=>metCriteria.includes(index))||metCriteria.length<=settings.metCriteria.length))
          return finish("PARTIAL","MISSION_NO_REVIEW_PROGRESS",deliverable.output_ref);
        if(h.deadline_at&&h.deadline_at.getTime()<=Date.now())return finish("PARTIAL","MISSION_DEADLINE_REACHED",deliverable.output_ref);
        const rev=settings.revision+1,newKey="revision_"+rev;
        return replan([...existing,{key:newKey,kind:"COGNITIVE",dependsOn:[finalKey,k,...existing.filter(x=>x.kind==="TOOL").map(x=>x.key)],instruction:"Revise the deliverable using the verifier findings. Do not invent evidence or repeat effects."},{key:"verify_"+rev,kind:"VERIFY",dependsOn:[newKey,...existing.filter(x=>x.kind==="TOOL").map(x=>x.key)],instruction:existing.find(x=>x.key==="verify")!.instruction}],rev,"MISSION_REPLAN_FROM_REVIEW",metCriteria);
      }
      return finish("QUEUED","MISSION_STEP_CONFIRMED",child.result_ref);
    }
    if(h.pause_requested_at)return pauseIfDrained();
    if(h.deadline_at&&h.deadline_at.getTime()<=Date.now())return finish("PARTIAL","MISSION_DEADLINE_REACHED");
    const selected=selectObjectiveSteps(validated.plan,steps.filter(s=>s.status==="DONE").map(s=>key(version,s)));
    if(selected.kind!=="READY")return finish("PARTIAL","MISSION_REVIEW_REQUIRED");
    const node=validated.plan.steps.find(s=>s.key===selected.nextKeys[0]),step=node&&byKey.get(node.key);
    if(!node||!step||step.status!=="READY")return finish("BLOCKED","MISSION_STEP_NOT_READY");
    const stepInput=inputSchema.parse(JSON.parse(step.input_ref));
    if(node.kind==="DETERMINISTIC"){
      const match=/^native_skill_(\d+)$/.exec(node.key),grant=match&&settings.nativeSkills?.[Number(match[1])];
      if(!grant)return finish("BLOCKED","MISSION_NATIVE_SKILL_SCOPE");
      const receipt=await executeMissionNativeSkill(db,{userId:h.user_id,taskId:h.id,conversationId:h.conversation_id,projectId:h.project_id},grant);
      if(!receipt)return finish("BLOCKED","MISSION_NATIVE_SKILL_UNAVAILABLE");
      const id=randomUUID();
      await db.query("INSERT INTO checkpoints(id,user_id,task_id,step_id,plan_version_id,fence,checkpoint_no,manifest_ref) VALUES($1,$2,$3,$4,$5,$6,1,$7)",
        [id,h.user_id,h.id,step.id,p.id,h.fence+1,JSON.stringify(receipt)]);
      await db.query("UPDATE steps SET status='DONE',output_ref=$3,checkpoint_ref=$3,version=version+1 WHERE user_id=$1 AND id=$2 AND status='READY'",[h.user_id,step.id,id]);
      return finish("QUEUED","MISSION_NATIVE_SKILL_CONFIRMED");
    }
    // A segmented objective (AION-001) is shown to steps as a bounded
    // reference; the segment count comes from the active plan's objseg
    // steps, which every replan carries forward verbatim.
    const objectiveSegments=validated.plan.steps.filter(s=>/^objseg_[0-9]+$/.test(s.key));
    const promptObjective=objectivePromptText(h.objective,objectiveSegments.length);
    // The reference in the prompt is only useful when the objective digests
    // are actually mounted, including on later planning pages and evaluation.
    // A prior context reduction already represents its source digests;
    // reattaching them would make the reduction repeat without progress.
    const represented=new Set<string>(),pendingKeys=[...node.dependsOn];
    const graphByKey=new Map(validated.plan.steps.map(s=>[s.key,s] as const));
    while(pendingKeys.length){
      const dep=pendingKeys.pop()!;
      if(represented.has(dep))continue;
      represented.add(dep);
      if(/^ctxseg_[0-9]+$/.test(dep)){
        const digest=graphByKey.get(dep);
        if(digest)pendingKeys.push(...digest.dependsOn);
      }
    }
    const inheritedObjective=!stepInput.contextFragments&&(node.kind==="COGNITIVE"||node.kind==="VERIFY")
      ?[...objectiveSegments,...validated.plan.steps.filter(s=>/^native_skill_[0-9]+$/.test(s.key))]
        .map(segment=>segment.key).filter(segment=>!represented.has(segment)):[];
    const mountedDependencies=[...node.dependsOn,...inheritedObjective];
    const makePromptPrefix=(key:string,instruction:string)=>missionPromptPrefix(h.id,key,promptObjective,settings.criteria,instruction);
    const promptPrefix=makePromptPrefix(node.key,stepInput.instruction);
    const dependencies:{key:string;text:string}[]=[];
    let dependencyBytes=2,integrityFailed=false;
    try{
      if(stepInput.contextFragments){
        // Digest (map) step: inject exactly the planned byte fragments of its
        // source dependencies. Coverage was planned byte-exactly against the
        // stored outputs, so the payload fits one call by construction; any
        // mismatch here is an integrity failure, not a size failure.
        for(const frag of stepInput.contextFragments){
          // The reserved $objective source tiles the stored objective
          // itself (no step row); every other fragment slices a completed
          // dependency's verified output.
          let sourceText:string;
          if(frag.key===OBJECTIVE_FRAGMENT_KEY)sourceText=h.objective;
          else{
            const source=byKey.get(frag.key);
            if(!source)throw Error("MISSION_FRAGMENT_SOURCE_MISSING");
            sourceText=await stepText(db,h,source);
          }
          const slice=sliceUtf8(sourceText,frag.offset,frag.bytes);
          if(slice.bytes!==frag.bytes)throw Error("MISSION_FRAGMENT_RANGE");
          const entry={key:fragmentLabel(frag.key,frag.offset),text:slice.text};
          dependencyBytes+=Buffer.byteLength(JSON.stringify(entry),"utf8")+1;
          // The budget decision sees the mounted prompt: the payload must
          // fit the room the actual prefix leaves inside the per-call
          // budget, not the whole budget on its own (bloco 1/5, item 1b).
          if(dependencyBytes>STEP_CONTEXT_BUDGET_BYTES-utf8Bytes(promptPrefix))throw Error("MISSION_FRAGMENT_BUDGET");
          dependencies.push(entry);
        }
      }else for(const dep of mountedDependencies){
        if(dep==="plan"||/^plan_page_[0-9]+$/.test(dep))continue;
        const entry={key:dep,text:await stepText(db,h,byKey.get(dep)!)};
        dependencyBytes+=Buffer.byteLength(JSON.stringify(entry),"utf8")+1;
        dependencies.push(entry);
      }
    }catch{integrityFailed=true;}
    if(integrityFailed)return finish("BLOCKED","MISSION_DEPENDENCY_INTEGRITY");
    const fullPromptBytes=utf8Bytes(promptPrefix)+utf8Bytes(JSON.stringify(dependencies));
    if(!stepInput.contextFragments&&node.kind!=="TOOL"&&fullPromptBytes>STEP_CONTEXT_BUDGET_BYTES){
      // AION-002: an oversized dependency set no longer ends the mission.
      // Segment the outputs into digest passes (map) and replan so this step
      // consumes the digests (reduce). Completed steps are carried verbatim;
      // only the consuming step is re-emitted, pointing at the digest steps.
      if(utf8Bytes(promptPrefix)+2>STEP_CONTEXT_BUDGET_BYTES)return finish("PARTIAL","MISSION_PROMPT_OVERHEAD_LIMIT");
      const instruction=digestInstruction(node.key);
      // Reserve for any key produced by freshKey (an integer suffix), not a sample key.
      const budget=digestPayloadBudget(makePromptPrefix("ctxseg_9007199254740991",instruction));
      let passes:ReturnType<typeof planContextSegments>;
      try{passes=planContextSegments(dependencies,budget);}
      catch(error){if(!(error instanceof Error)||error.message!=="CONTEXT_SEGMENT_BUDGET")throw error;return finish("PARTIAL","MISSION_PROMPT_OVERHEAD_LIMIT");}
      if(!passes.length)return finish("PARTIAL","MISSION_PROMPT_OVERHEAD_LIMIT");
      const usedKeys=new Set(validated.plan.steps.map(s=>s.key));
      let counter=0;const freshKey=()=>{let k="";do{k="ctxseg_"+(++counter);}while(usedKeys.has(k));usedKeys.add(k);return k;};
      const digestSteps:GraphStep[]=passes.map(pass=>({key:freshKey(),kind:"COGNITIVE",priority:5,dependsOn:[...new Set(pass.fragments.map(f=>f.key))],instruction,contextFragments:pass.fragments}));
      const structural=node.dependsOn.filter(d=>d==="plan"||/^plan_page_[0-9]+$/.test(d));
      const graph:GraphStep[]=[...validated.plan.steps.map(x=>{
        const xi=inputSchema.parse(JSON.parse(byKey.get(x.key)!.input_ref));
        const base:GraphStep={...x,instruction:xi.instruction,...(xi.tool?{tool:xi.tool}:{}),...(xi.contextFragments?{contextFragments:xi.contextFragments}:{})};
        return x.key===node.key?{...base,dependsOn:[...structural,...digestSteps.map(s=>s.key)]}:base;
      }),...digestSteps];
      if(validateObjectivePlan({schemaVersion:1,steps:graph.map(({instruction:_,tool:__,contextFragments:___,...s})=>s)}).kind!=="VALID")return finish("PARTIAL","MISSION_PLAN_GRAPH_REVIEW");
      const carried=new Map(steps.filter(x=>x.status==="DONE").map(x=>[key(version,x),x]));
      await savePlan(db,h,version+1,p.id,graph,carried,"MISSION_CONTEXT_SEGMENTED");
      await db.query("UPDATE tasks SET active_plan_version=$3 WHERE user_id=$1 AND id=$2",[h.user_id,h.id,version+1]);
      return finish("QUEUED","MISSION_CONTEXT_SEGMENTED");
    }
    if(node.kind==="TOOL"){
      const input=inputSchema.parse(JSON.parse(step.input_ref));
      if(!input.tool||input.prepared)return finish("BLOCKED","MISSION_TOOL_SCOPE");
      const prepared:PreparedTool={spec:input.tool,operationId:randomUUID()};
      if(input.tool.kind==="artifact"){
        // Chapter steps are the ones the outline replan created for ONE
        // draft (keys "<draft>_ch_<n>" sharing a single prefix): they take
        // the deterministic chapter-assembly path with its hash manifest.
        // Every other dependency set keeps the multi-draft path, which
        // inlines small values and references larger ones by source.
        const volumeStep=/^avx_[0-9a-f]{24}_[0-9]{2}$/.test(node.key);
        const chaptered=(dependencies.length>1||(volumeStep&&dependencies.length===1))&&dependencies.every(d=>/_ch_[0-9]+$/.test(d.key))&&
          new Set(dependencies.map(d=>d.key.replace(/_ch_[0-9]+$/,""))).size===1;
        if(chaptered){
          try{
            const spec=input.tool;
            const volumes=spec.format==="docx"||spec.format==="pdf"?planArtifactVolumes(spec.format,dependencies):[];
            if(volumes.length>1){
              const suffix="."+spec.format;
              const hasSuffix=spec.name.toLowerCase().endsWith(suffix);
              const stem=hasSuffix?spec.name.slice(0,-suffix.length):spec.name;
              const volumeNodes=volumes.map((chapterKeys,index):GraphStep=>{
                const label=" — Volume "+(index+1)+" de "+volumes.length;
                const prefix=stem.slice(0,120-label.length-(hasSuffix?suffix.length:0)).replace(/[\uD800-\uDBFF]$/,"");
                return {...node,key:"avx_"+hash(node.key).slice(0,24)+"_"+String(index+1).padStart(2,"0"),dependsOn:chapterKeys,
                  instruction:input.instruction,tool:{...spec,name:prefix+label+(hasSuffix?suffix:"")}};
              });
              const volumeKeys=volumeNodes.map(volume=>volume.key);
              const remaining:GraphStep[]=validated.plan.steps.filter(x=>x.key!==node.key).map(x=>{
                const prior=inputSchema.parse(JSON.parse(byKey.get(x.key)!.input_ref));
                return {...x,dependsOn:x.dependsOn.flatMap(dep=>dep===node.key?volumeKeys:[dep]),
                  instruction:prior.instruction,...(prior.tool?{tool:prior.tool}:{}),
                  ...(prior.contextFragments?{contextFragments:prior.contextFragments}:{})};
              });
              const graph=[...remaining,...volumeNodes];
              const plain=graph.map(({instruction:_,tool:__,contextFragments:___,...step})=>step);
              if(utf8Bytes(JSON.stringify(graph))>2_000_000||validateObjectivePlan({schemaVersion:1,steps:plain}).kind!=="VALID"){
                return finish("PARTIAL","MISSION_ARTIFACT_VOLUME_GRAPH_LIMIT");
              }
              const carried=new Map(steps.filter(x=>x.status==="DONE").map(x=>[key(version,x),x]));
              await savePlan(db,h,version+1,p.id,graph,carried,"MISSION_ARTIFACT_VOLUMES_PLANNED");
              await db.query("UPDATE tasks SET active_plan_version=$3 WHERE user_id=$1 AND id=$2",[h.user_id,h.id,version+1]);
              return finish("QUEUED","MISSION_ARTIFACT_VOLUMES_PLANNED");
            }
            const assembled=assembleArtifactChapters(spec.format,dependencies,{allowSingleVolumeChapter:volumeStep});
            prepared.value=assembled.value;
            prepared.assembly=assembled.manifest;
          }catch(error){
            if(error instanceof Error&&["ARTIFACT_VOLUME_COUNT_LIMIT","ARTIFACT_VOLUME_CHAPTER_LIMIT"].includes(error.message))
              return finish("PARTIAL",error.message);
            if(error instanceof Error&&["ARTIFACT_CHAPTER_INVALID","ARTIFACT_ASSEMBLY_TOO_LARGE"].includes(error.message))return finish("PARTIAL","MISSION_ARTIFACT_CHAPTER_INVALID");
            throw error;
          }
        }else{
          try{
            if(!dependencies.length||dependencies.length>8)throw Error("DRAFT_REQUIRED");
            const value=assembleMissionArtifactDrafts(dependencies.map(draft=>draft.text),input.tool.format);
            // An outline that was never chaptered is not an artifact value
            // (json drafts are exempt: there the shape can be real content).
            if(dependencies.length===1&&input.tool.format!=="json"&&isChapterOutlineShape(value))throw Error("DRAFT_REQUIRED");
            if(dependencies.length>1||dependencyBytes>100000||utf8Bytes(JSON.stringify({...prepared,value}))>100000){
              prepared.artifactSources=dependencies.map(draft=>{
                const src=byKey.get(draft.key);
                const childId=src&&inputSchema.parse(JSON.parse(src.input_ref)).childId;
                if(!childId||!src?.output_ref||src.kind!=="COGNITIVE")throw Error("DRAFT_REQUIRED");
                return {childId,messageId:src.output_ref,sha256:missionDraftHash(draft.text),bytes:utf8Bytes(draft.text)};
              });
            }else prepared.value=value;
          }catch{return finish("PARTIAL",dependencyBytes>100000?"MISSION_CONTEXT_LIMIT":"MISSION_ARTIFACT_DRAFT_INVALID");}
        }
      }
      if(Buffer.byteLength(JSON.stringify(prepared),"utf8")>(input.tool.kind==="artifact"&&prepared.assembly?ARTIFACT_ASSEMBLY_MAX_BYTES:100000))return finish("PARTIAL","MISSION_TOOL_INPUT_LIMIT");
      await db.query("UPDATE steps SET status='WAITING',input_ref=$3,version=version+1 WHERE user_id=$1 AND id=$2 AND status='READY'",[h.user_id,step.id,JSON.stringify({...input,prepared})]);
      return finish(needsApproval(input.tool)?"WAITING_APPROVAL":"QUEUED",needsApproval(input.tool)?"MISSION_TOOL_APPROVAL_REQUIRED":"MISSION_TOOL_PREPARED");
    }
    const prompt=promptPrefix+JSON.stringify(dependencies);
    if(Buffer.byteLength(prompt,"utf8")>STEP_CONTEXT_BUDGET_BYTES)return finish("PARTIAL","MISSION_CONTEXT_LIMIT");
    await enqueueChild(db,h,step,prompt);return finish("QUEUED","MISSION_STEP_QUEUED");
  });
}
async function projectChatMissionResult(db:AuthClient,h:Head,origin:ChatOrigin,result:string){
  const {rows:assets}=await db.query<{id:string}>(
    `SELECT a.id FROM artifacts a JOIN artifact_versions v ON v.id=a.current_version_id AND v.user_id=a.user_id
      AND v.artifact_id=a.id AND v.status='READY'
      WHERE a.user_id=$1 AND a.task_id=$2 AND a.project_id IS NOT DISTINCT FROM $3::uuid AND a.status='READY'
      ORDER BY a.created_at,a.id`,[h.user_id,h.id,h.project_id]);
  const links=assets.map((a,i)=>"[Baixar arquivo "+(i+1)+"](/api/v1/artifacts/"+a.id+"/download)").join("\n");
  const text=result+(links?"\n\n"+links:"");
  const generationId=randomUUID();
  const {rows:[msg]}=await db.query<{id:string;version:number}>(`
    INSERT INTO messages(user_id,conversation_id,reply_to_id,role,content_text,generation_id,project_id,status,seq)
    SELECT $1,$2,$3,'ASSISTANT',$4,$5,$6,'STREAMING',COALESCE(MAX(seq),0)+1
    FROM messages WHERE user_id=$1 AND conversation_id=$2 RETURNING id,version`,
    [h.user_id,h.conversation_id,origin.messageId,text.slice(0,240),generationId,h.project_id]);
  if(!msg)throw Error("MISSION_CHAT_DELIVERY_MISSING");
  // Preserve the full verified result; each segment follows the chat byte limit.
  const sections=Array.from(text);
  let segment="",n=1;
  const append=async()=>{if(!segment)return;
    const r=await commitInlineSegment(db,{userId:h.user_id,conversationId:h.conversation_id,
      messageId:msg.id,generationId,projectId:h.project_id,segmentNo:n++,text:segment});
    if(r.kind!=="COMMITTED")throw Error("MISSION_CHAT_DELIVERY_CONFLICT");
  };
  for(const c of sections){
    if(segment.length>=2000){await append();segment="";}
    segment+=c;
  }
  await append();
  const {rows:[saved]}=await db.query<{version:number}>(`
    UPDATE messages SET status='COMPLETE',version=version+1,updated_at=clock_timestamp()
    WHERE user_id=$1 AND id=$2 RETURNING version`,[h.user_id,msg.id]);
  if(!saved)throw Error("MISSION_CHAT_DELIVERY_MISSING");
  await appendConversationEvent(db,{userId:h.user_id,conversationId:h.conversation_id,eventType:"MESSAGE_COMPLETED",
    entityId:msg.id,entityVersion:saved.version});
}
export async function cognitiveMissionView(pool:AuthPool,userId:string,id:string){
  const {rows:[h]}=await pool.query<{id:string;title:string;status:string;reason_code:string|null;active_plan_version:number;result_ref:string|null;deadline_at:Date|null;priority:number}>("SELECT id,title,status,reason_code,active_plan_version,result_ref,deadline_at,priority FROM tasks WHERE user_id=$1 AND id=$2 AND kind='MISSION' AND authorized_scope=$3::jsonb",[userId,id,scope]);if(!h)return null;
  const {rows:steps}=await pool.query<{id:string;step_key:string;kind:string;status:string;output_ref:string|null;input_ref:string;
    runner_wait:"PROVIDER_RESULT_OR_COST"|"ACCEPTANCE_UNKNOWN"|null}>(`
    SELECT s.id,s.step_key,s.kind,s.status,s.output_ref,s.input_ref,
      CASE WHEN s.kind='TOOL' AND s.status IN ('RUNNING','RECONCILING') THEN (
        SELECT CASE WHEN o.provider_ref ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$' THEN 'PROVIDER_RESULT_OR_COST'
          WHEN o.provider_ref='runner:pending:' || o.id::text THEN 'ACCEPTANCE_UNKNOWN' END
        FROM operations o WHERE o.user_id=s.user_id AND o.task_id=s.task_id AND o.step_id=s.id
          AND o.tool_id='mission.runner' AND o.status IN ('DISPATCHING','UNCERTAIN')
          AND o.provider_ref IS NOT NULL
        ORDER BY o.updated_at DESC,o.id LIMIT 1
      ) END AS runner_wait
    FROM steps s JOIN plan_versions p ON p.user_id=s.user_id AND p.id=s.plan_version_id AND p.task_id=s.task_id
    WHERE s.user_id=$1 AND s.task_id=$2 AND p.version_no=$3 ORDER BY s.created_at,s.step_key
  `,[userId,id,h.active_plan_version]);
  return {...h,steps:steps.map(({input_ref,...step})=>{
    if(step.kind!=="TOOL"||step.status!=="WAITING")return {...step,approval:undefined};
    const p=inputSchema.parse(JSON.parse(input_ref)).prepared;
    return p?{...step,approval:{required:needsApproval(p.spec),operationId:p.operationId,paramsHash:missionApprovalHash(p),input:p.spec}}:{...step,approval:undefined};
  })};
}
