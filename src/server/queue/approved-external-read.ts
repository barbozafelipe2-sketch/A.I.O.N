import {investigateGitHub} from "../integrations/github/investigation-tools.js";
import {investigationWebResult,readInvestigationWeb,investigationWebCandidates} from "../chat/investigation-web.js";
import type {InvestigationRequest} from "../chat/investigation-contract.js";
import type {InvestigationReceipt} from "../chat/investigation-memory.js";
import {claimReviews} from "../integrations/search/claim-evidence.js";
import {lockConversation,appendConversationEvent} from "../chat/events.js";
import {chooseResearchPage,chooseResearchPages,localSearchLink,publicSearchLocality,researchMode,type ResearchMode,type BrowserTrigger} from "../chat/research-intent.js";
import type {PublicBrowserGoal} from "../integrations/public-page/observed-navigation.js";
import {logEvent} from "../observability/log.js";
import {pageEvidence,readResearchSources} from "../integrations/public-page/browser.js";
import {productionFeature} from "../config/production-feature.js";
import {localClock,unsafePublicResearch} from "../chat/public-context.js";
import {publicPageTarget} from "../../shared/contracts/public-page.js";
import {isChatGitHubSnapshot} from "../../shared/contracts/github-audit.js";
import {createHash} from "node:crypto";
import {z} from "zod";
import {assertContextualPublicSearchQuery,assertPublicSearchQuery,publicSearchFailureCode} from "../../shared/contracts/public-search-tool.js";
import type {BudgetLimits} from "../budget/ledger.js";
import {executeFromChat,recent,sources} from "../integrations/search/service.js";
import {searchConfig} from "../integrations/search/transport.js";
import type {AuthPool,AuthClient} from "../auth/identity.js";
import {integrationReadInput,executeGoogleRead,executeGitHubRead,executeLinkedGitHubRead,githubReadConfig} from "../integrations/hosted-read.js";
import {activeGitHubGrant,githubLinkConfig,linkedGitHub,permittedGitHubSnapshot,publicGitHubSnapshot} from "../integrations/github/linked-account.js";
import {readFollowUp,chainCredentialScope,resolveReadFollowUp,boundedChainResult} from "../integrations/read-chain.js";
import type {IntegrationReadInput} from "../integrations/hosted-read.js";
import {grant,oauthServices,settings} from "../integrations/workspace/oauth.js";

const publicPageRead=z.object({action:z.literal("web.publicPage"),url:z.string().max(2048).refine(url=>publicPageTarget(url)?.href===url)}).strict();
export function publicPageEnabled(env:Record<string,string|undefined>=process.env){
  return productionFeature(env,"AION_CHAT_PUBLIC_PAGE_ENABLED");
}
export function chatReadIsNativeSource(action:string|undefined){
  return isChatGitHubSnapshot(action)||action==="web.publicPage";
}
export const externalReadConsent=z.object({input:z.union([publicPageRead,integrationReadInput]),allowModelAccess:z.literal(true),dispatchMode:z.enum(["BEFORE_BRAIN","ON_REQUEST"]).optional(),followUp:readFollowUp.optional()}).strict();
const searchRead=z.object({action:z.literal("web.publicSearch"),query:z.string().max(240)
  .refine(query=>{const checked=assertPublicSearchQuery(query);return checked.ok&&checked.query===query;})}).strict();
const sessionBinding={sessionId:z.string().uuid(),expiresAt:z.number().int().positive()};
const storedApprovedRead=externalReadConsent.extend(sessionBinding).strict();
const storedSearchRead=z.object({input:searchRead,allowModelAccess:z.literal(true),dispatchMode:z.literal("ON_REQUEST"),
  anchorTaskId:z.string().uuid().optional(),explicitPublicQuery:z.literal(true).optional(),...sessionBinding}).strict()
    .refine(c=>!(c.anchorTaskId&&c.explicitPublicQuery));
/** A client can supply an exact outbound query, never a stored grant. */
export function explicitNativeSearchGrant(query:string,session:{id:string;expiresAt:number}){
  if(session.expiresAt<=Date.now())return null;
  return storedSearchRead.parse({input:{action:"web.publicSearch",query},allowModelAccess:true,
    dispatchMode:"ON_REQUEST",sessionId:session.id,expiresAt:session.expiresAt,explicitPublicQuery:true});
}
export function isExplicitNativeSearchGrant(consent:z.infer<typeof storedExternalConsent>|null){
  return consent?.input.action==="web.publicSearch"&&"explicitPublicQuery" in consent&&consent.explicitPublicQuery===true;
}
// Stored authorization is created only by the server.
export const storedExternalConsent=z.union([storedApprovedRead,storedSearchRead]);
export function nativeChatSearchConfig(modelId:string|undefined,env:Record<string,string|undefined>=process.env){
  return productionFeature(env,"AION_NATIVE_PUBLIC_SEARCH_ENABLED")?searchConfig(modelId,env):null;
}
export function nativeSearchGrant(text:string,session:{id:string;expiresAt:number},anchorTaskId?:string){
  if(unsafePublicResearch(text))return null;
  const checked=assertPublicSearchQuery(text.replace(/^\/(?:web|buscar|pesquisar|search)\s+/iu,""));
  if(!checked.ok||session.expiresAt<=Date.now())return null;
  return storedSearchRead.parse({input:{action:"web.publicSearch",query:checked.query},allowModelAccess:true,
    dispatchMode:"ON_REQUEST",sessionId:session.id,expiresAt:session.expiresAt,...(anchorTaskId?{anchorTaskId}:{})});
}

export async function readNativeSearchAnchor(db:Pick<AuthPool,"query">,scope:{
  userId:string;conversationId:string;beforeSeq:number;sessionId:string;anchorTaskId?:string;afterSeq?:number;
}){
  const {rows:[prior]}=await db.query<{task_id:string;value:unknown;payload_hash:string;response_ref:string}>(
    `SELECT t.id AS task_id,t.acceptance->'externalRead' AS value,p.payload_hash,p.response_ref
     FROM messages m
     JOIN tasks t ON t.user_id=m.user_id AND t.conversation_id=m.conversation_id AND t.source_message_id=m.id
       AND t.project_id IS NULL AND t.root_task_id IS NULL AND t.kind='CHAT' AND t.status='COMPLETED'
     JOIN api_idempotency p ON p.user_id=t.user_id AND p.route_key=$5 AND p.request_id=t.id::text
       AND p.status='CONFIRMED' AND p.expires_at>clock_timestamp()
     WHERE m.user_id=$1 AND m.conversation_id=$2 AND m.role='USER' AND m.project_id IS NULL AND m.content_ref IS NULL
       AND m.seq=(SELECT max(n.seq) FROM messages n WHERE n.user_id=$1 AND n.conversation_id=$2
         AND n.role='USER' AND n.project_id IS NULL AND n.seq<$3 AND n.seq>$6)
       AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.user_id=$1 AND r.conversation_id=$2
         AND r.project_id IS NULL AND r.revision_of_id=m.id)
       AND ($4::uuid IS NULL OR t.id=$4)
     ORDER BY t.created_at DESC,t.id DESC LIMIT 1`,
    [scope.userId,scope.conversationId,scope.beforeSeq,scope.anchorTaskId??null,route,scope.afterSeq??0]);
  if(!prior)return null;
  const checked=storedSearchRead.safeParse(prior.value);
  if(!checked.success||checked.data.explicitPublicQuery||checked.data.sessionId!==scope.sessionId||checked.data.expiresAt<=Date.now())return null;
  const saved=confirmedSearchReceipt(checked.data,prior);
  return saved?{taskId:prior.task_id,query:saved.query}:null;
}
type Consent=z.infer<typeof storedExternalConsent>;
type Lease={userId:string;taskId:string;worker:string;taskFence:number;projectId:string|null};
type Receipt={text:string;hash:string;consent:Consent;credentialHash:string;query?:string;researchMode?:ResearchMode;locality?:string};
type Options={ownerSub:string;origin:string;secret:string;keys?:string;env:Record<string,string|undefined>;nativeSourcesOnly?:boolean;search?:{modelId:string;limits:BudgetLimits}};
export type ExternalReadOptions=Options;
const route="CORE_APPROVED_EXTERNAL_READ_V1";
const hash=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
const receiptSchema=z.object({text:z.string().max(6000),hash:z.string().length(64),credentialHash:z.string().length(64),
  query:z.string().min(3).max(240).optional(),researchMode:researchMode.optional(),locality:z.string().min(3).max(80).optional()}).strict();
function readPayloadHash(c:Consent,query?:string,mode?:ResearchMode,locality?:string){
  if(mode)return hash(JSON.stringify({consent:c,query,mode,...(locality?{locality}:{})}));
  return hash(query&&c.input.action==="web.publicSearch"&&query!==c.input.query?JSON.stringify({consent:c,query}):JSON.stringify(c));
}
function decodeReceipt(c:Consent,row:{payload_hash:string;response_ref:string}){
  try{
    const saved=receiptSchema.parse(JSON.parse(row.response_ref));
    if(saved.query){
      const checked=assertPublicSearchQuery(saved.query);
      if(c.input.action!=="web.publicSearch"||!checked.ok||checked.query!==saved.query||unsafePublicResearch(saved.query))return null;
    }
    return (!saved.locality||c.input.action==="web.publicSearch"&&saved.researchMode==="LOCATE_PLACES"&&publicSearchLocality(saved.query??c.input.query,saved.locality)===saved.locality)&&(!saved.researchMode||c.input.action==="web.publicSearch")&&readPayloadHash(c,saved.query,saved.researchMode,saved.locality)===row.payload_hash&&hash(saved.text)===saved.hash?saved:null;
  }catch{return null;}
}
function confirmedSearchReceipt(c:z.infer<typeof storedSearchRead>,row:{payload_hash:string;response_ref:string}){
  const saved=decodeReceipt(c,row);
  if(!saved)return null;
  try{
    const view=z.object({action:z.literal("web.publicSearch"),trust:z.literal("UNTRUSTED_EXTERNAL_DATA"),
      result:z.object({status:z.literal("SOURCES_AVAILABLE"),sources:z.array(z.unknown()).min(1)})}).safeParse(JSON.parse(saved.text));
    return view.success?{...saved,query:saved.query??c.input.query}:null;
  }catch{return null;}
}
export function externalChatReadsEnabled(env:Record<string,string|undefined>=process.env){
  return productionFeature(env,"AION_CHAT_EXTERNAL_READS_ENABLED")&&productionFeature(env,"AION_INTEGRATION_READS_ENABLED");
}
async function tx<T>(pool:AuthPool,work:(db:AuthClient)=>Promise<T>){
  const db=await pool.connect();
  try{await db.query("BEGIN");const result=await work(db);await db.query("COMMIT");return result;}
  catch(e){await db.query("ROLLBACK").catch(()=>undefined);throw e;}finally{db.release();}
}
export async function readExternalConsent(db:Pick<AuthPool,"query">,userId:string,taskId:string){
  const {rows:[row]}=await db.query<{value:unknown}>("SELECT acceptance->'externalRead' AS value FROM tasks WHERE user_id=$1 AND id=$2 AND kind='CHAT'",[userId,taskId]);
  if(!row||row.value===null||row.value===undefined)return null;
  return storedExternalConsent.parse(row.value);
}
function allowsExternalRead(c:Consent,o:Options){
  if(c.input.action==="web.publicSearch")return !o.nativeSourcesOnly&&!!o.search&&!!nativeChatSearchConfig(o.search.modelId,o.env);
  if(c.input.action==="web.publicPage")return c.dispatchMode==="ON_REQUEST"&&publicPageEnabled(o.env);
  if(isChatGitHubSnapshot(c.input.action))return o.env.AION_CHAT_PUBLIC_GITHUB_ENABLED!=="0";
  return !o.nativeSourcesOnly&&externalChatReadsEnabled(o.env);
}
async function singleCredential(db:Pick<AuthPool,"query">,userId:string,c:Consent,o:Options,lock=false){
  if(!allowsExternalRead(c,o)||c.expiresAt<=Date.now())return null;
  const {rows:[session]}=await db.query("SELECT id FROM sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND expires_at>clock_timestamp()"+(lock?" FOR SHARE":""),[c.sessionId,userId]);
  if(!session)return null;
  if(c.input.action==="web.publicPage")return hash("PUBLIC_HTTPS_NO_CREDENTIAL");
  if(c.input.action==="web.publicSearch"){
    const cfg=o.search&&nativeChatSearchConfig(o.search.modelId,o.env);
    return cfg?hash(JSON.stringify(["PUBLIC_SEARCH",cfg.endpoint.href,cfg.tariff,cfg.key])):null;
  }
  if(c.input.action==="github.publicSnapshot")return hash("PUBLIC_GITHUB_NO_CREDENTIAL");
  if(c.input.action==="github.repositorySnapshot"){
    const cfg=githubLinkConfig(o.origin,o.keys,o.env);
    const grantId=cfg?await activeGitHubGrant(db,userId,cfg,lock):null;
    return grantId?hash(JSON.stringify(["GITHUB_LINKED",cfg!.clientId,grantId])):hash("PUBLIC_GITHUB_NO_CREDENTIAL");
  }
  if(c.input.action.startsWith("github.")){
    if(!productionFeature(o.env,"AION_GITHUB_READ_ENABLED"))return null;
    const link=githubLinkConfig(o.origin,o.keys,o.env);
    const grantId=link?await activeGitHubGrant(db,userId,link,lock):null;
    if(link&&grantId)return hash(JSON.stringify(["GITHUB_LINKED",link.clientId,grantId]));
    const cfg=githubReadConfig(o.env);
    return cfg?hash(JSON.stringify([cfg.appId,cfg.installation,cfg.repos,cfg.pem])):null;
  }
  const service=oauthServices.parse(c.input.action.split(".")[0]);
  const cfg=settings(service,o.origin,o.keys);if(!cfg)return null;
  const {rows:[row]}=await db.query<{ciphertext:string}>("SELECT ciphertext FROM oauth_credentials WHERE user_id=$1 AND provider='google' AND service=$2 AND subject=$3 AND revoked_at IS NULL"+(lock?" FOR SHARE":""),[userId,service,o.ownerSub]);
  return row?hash(row.ciphertext):null;
}
export function approvedReadChain(c:{input:{action:string;name?:string;repo?:string;page?:number;pageToken?:string};followUp?:z.infer<typeof readFollowUp>}){
  return !c.followUp||!!chainCredentialScope(c.input,c.followUp);
}
async function credential(db:Pick<AuthPool,"query">,userId:string,c:Consent,o:Options,lock=false){
  const first=await singleCredential(db,userId,c,o,lock);
  if(!first||!("followUp" in c)||!c.followUp)return first;
  const scope=chainCredentialScope(c.input,c.followUp);
  if(!scope)return null;
  const next=storedApprovedRead.parse({input:scope,allowModelAccess:true,dispatchMode:c.dispatchMode,sessionId:c.sessionId,expiresAt:c.expiresAt});
  const second=await singleCredential(db,userId,next,o,lock);
  return second?hash(JSON.stringify([first,second])):null;
}
export function makeExternalChatRuntime(pool:AuthPool,o:Options){
  async function queryAuthorized(db:Pick<AuthPool,"query">,lease:Lease,c:Consent,query?:string){
    if(query===undefined)return true;
    if(c.input.action!=="web.publicSearch"||unsafePublicResearch(query))return false;
    if(assertContextualPublicSearchQuery(query,[c.input.query]).ok)return true;
    if(!("anchorTaskId" in c)||!c.anchorTaskId)return false;
    const {rows:[current]}=await db.query<{conversation_id:string;seq:number}>(`SELECT t.conversation_id,m.seq
      FROM tasks t JOIN messages m ON m.user_id=t.user_id AND m.id=t.source_message_id AND m.conversation_id=t.conversation_id
      WHERE t.user_id=$1 AND t.id=$2 AND t.project_id IS NULL AND m.project_id IS NULL`,[lease.userId,lease.taskId]);
    const anchor=current&&await readNativeSearchAnchor(db,{userId:lease.userId,conversationId:current.conversation_id,
      beforeSeq:current.seq,sessionId:c.sessionId,anchorTaskId:c.anchorTaskId});
    return !!anchor&&assertContextualPublicSearchQuery(query,[c.input.query,anchor.query]).ok;
  }
  async function authorize(db:Pick<AuthPool,"query">,lease:Lease,receipt:Receipt){
    const live=await readExternalConsent(db,lease.userId,lease.taskId);
    return !!live&&hash(JSON.stringify(live))===hash(JSON.stringify(receipt.consent))&&
      await queryAuthorized(db,lease,live,receipt.query)&&await credential(db,lease.userId,live,o,true)===receipt.credentialHash;
  }
  /** Extend only an existing, verified read grant, never a model-specified
   * repo, revision, credential, or search term. The original receipt remains
   * the evidence anchor. Each subsequent call has its own durable checkpoint. */
  function investigationScope(receipt:Receipt,prior:readonly InvestigationReceipt[]){
    const c=receipt.consent;
    const envelope=z.object({action:z.string(),trust:z.literal("UNTRUSTED_EXTERNAL_DATA"),result:z.unknown()}).safeParse(JSON.parse(receipt.text));
    if(!envelope.success||envelope.data.action!==c.input.action||hash(receipt.text)!==receipt.hash)return null;
    if(c.input.action==="github.repositorySnapshot"||c.input.action==="github.publicSnapshot"){
      if(c.input.file)return null; // Exact file consent is not repository-wide.
      const pin=z.object({mode:z.literal("FIRST_PASS_ONLY"),repo:z.string(),commit:z.string().regex(/^[a-f0-9]{40}$/)}).safeParse(envelope.data.result);
      return pin.success&&pin.data.repo.toLowerCase()===c.input.repo.toLowerCase()?{kind:"github" as const,repo:c.input.repo,commit:pin.data.commit}:null;
    }
    if(!publicPageEnabled(o.env)||c.input.action!=="web.publicPage"&&c.input.action!=="web.publicSearch")return null;
    const priorResults=prior.flatMap(r=>{
      const parsed=r.kind==="web"?investigationWebResult.safeParse(r.value):null;
      return parsed?.success?[parsed.data]:[];
    });
    const context={ownerText:c.input.action==="web.publicPage"?c.input.url:null,
      externalResults:[envelope.data.result],priorResults,...(c.input.action==="web.publicSearch"?{authorizedQuery:receipt.query??c.input.query}:{})};
    const candidates=investigationWebCandidates(context.ownerText,context.externalResults,context.priorResults);
    return candidates.length?{kind:"web" as const,context,candidates}:null;
  }
  async function readInvestigation(lease:Lease,receipt:Receipt,request:InvestigationRequest,prior:readonly InvestigationReceipt[],live:()=>Promise<boolean>){
    const scope=investigationScope(receipt,prior);
    if(!scope||scope.kind!==request.kind||!await live()||!await authorize(pool,lease,receipt))throw Error("INVESTIGATION_SOURCE_CHANGED");
    const ensureAuthorized=async()=>await live()&&await authorize(pool,lease,receipt);
    if(scope.kind==="github"&&request.kind==="github"){
      const c=receipt.consent;
      const anonymous=receipt.credentialHash===hash("PUBLIC_GITHUB_NO_CREDENTIAL");
      const cfg=!anonymous?githubLinkConfig(o.origin,o.keys,o.env):null;
      if(!anonymous&&!cfg)throw Error("INVESTIGATION_SOURCE_CHANGED");
      const access=async()=>anonymous?null:await linkedGitHub(pool,lease.userId,c.sessionId,o.secret,cfg!).access();
      return investigateGitHub({repo:scope.repo,commit:scope.commit},request.args,{access,ensureAuthorized});
    }
    if(scope.kind==="web"&&request.kind==="web"){
      if(!publicPageEnabled(o.env))throw Error("INVESTIGATION_SOURCE_CHANGED");
      const value=await readInvestigationWeb(request.args,scope.context);
      if(!await ensureAuthorized())throw Error("INVESTIGATION_SOURCE_CHANGED");
      return value;
    }
    throw Error("INVESTIGATION_SOURCE_CHANGED");
  }
  async function chainStage<T>(lease:Lease,c:Consent,credentialHash:string,stage:number,input:IntegrationReadInput,
    work:()=>Promise<T>,parse:(value:unknown)=>T):Promise<T>{
    const stageRoute=route+"_CHAIN_"+stage;
    const paramsHash=hash(JSON.stringify([c,input,stage]));
    const live=async(db:AuthClient)=>{
      const {rows:[control]}=await db.query<{dispatch_enabled:boolean}>("SELECT dispatch_enabled FROM system_controls WHERE user_id=$1 FOR UPDATE",[lease.userId]);
      const {rows:[task]}=await db.query<{value:unknown}>("SELECT acceptance->'externalRead' AS value FROM tasks WHERE user_id=$1 AND id=$2 AND kind='CHAT' AND project_id IS NULL AND status='RUNNING' AND lease_owner=$3 AND fence=$4 AND lease_until>clock_timestamp() AND cancel_requested_at IS NULL AND pause_requested_at IS NULL FOR UPDATE",[lease.userId,lease.taskId,lease.worker,lease.taskFence]);
      if(!control?.dispatch_enabled||!task||hash(JSON.stringify(storedExternalConsent.parse(task.value)))!==hash(JSON.stringify(c))||
        await credential(db,lease.userId,c,o,true)!==credentialHash)throw Error("EXTERNAL_READ_NOT_AUTHORIZED");
    };
    const claim=await tx(pool,async db=>{
      await live(db);
      const {rows:[prior]}=await db.query<{payload_hash:string;status:string;response_ref:string|null}>("SELECT payload_hash,status,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3",[lease.userId,stageRoute,lease.taskId]);
      if(prior){
        if(prior.status!=="CONFIRMED"||prior.payload_hash!==paramsHash||!prior.response_ref)throw Error("EXTERNAL_READ_REVIEW_REQUIRED");
        const saved=z.object({value:z.unknown(),hash:z.string().length(64),credentialHash:z.string().length(64)}).strict().parse(JSON.parse(prior.response_ref));
        if(saved.credentialHash!==credentialHash||hash(JSON.stringify(saved.value))!==saved.hash)throw Error("EXTERNAL_READ_REVIEW_REQUIRED");
        return {replayed:true as const,value:parse(saved.value)};
      }
      await db.query("INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,status,expires_at) VALUES($1,$2,$3,$4,'PENDING',to_timestamp($5::float8/1000))",[lease.userId,stageRoute,lease.taskId,paramsHash,c.expiresAt]);
      return {replayed:false as const};
    });
    if(claim.replayed)return claim.value;
    if(await credential(pool,lease.userId,c,o)!==credentialHash)throw Error("EXTERNAL_READ_NOT_AUTHORIZED");
    const {rows:[allowed]}=await pool.query("SELECT t.id FROM tasks t JOIN system_controls c ON c.user_id=t.user_id AND c.dispatch_enabled WHERE t.user_id=$1 AND t.id=$2 AND t.status='RUNNING' AND t.lease_owner=$3 AND t.fence=$4 AND t.lease_until>clock_timestamp() AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL",[lease.userId,lease.taskId,lease.worker,lease.taskFence]);
    if(!allowed)throw Error("EXTERNAL_READ_NOT_AUTHORIZED");
    const value=await work();
    const saved={value,hash:hash(JSON.stringify(value)),credentialHash};
    await tx(pool,async db=>{
      await live(db);
      const {rows}=await db.query("UPDATE api_idempotency SET status='CONFIRMED',response_ref=$5 WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND payload_hash=$4 AND status='PENDING' RETURNING request_id",[lease.userId,stageRoute,lease.taskId,paramsHash,JSON.stringify(saved)]);
      if(!rows.length)throw Error("EXTERNAL_READ_RECEIPT_CONFLICT");
    });
    return value;
  }
  async function readIntegration(lease:Lease,c:Consent,input:IntegrationReadInput){
    if(input.action.startsWith("github.")){
      if(!productionFeature(o.env,"AION_GITHUB_READ_ENABLED"))throw Error("DISABLED");
      const cfg=githubLinkConfig(o.origin,o.keys,o.env);
      const binding=cfg?await activeGitHubGrant(pool,lease.userId,cfg):null;
      if(cfg&&binding){
        const link=linkedGitHub(pool,lease.userId,c.sessionId,o.secret,cfg);
        const result=await executeLinkedGitHubRead(input,async()=>{
          const token=await link.access();
          if(await activeGitHubGrant(pool,lease.userId,cfg)!==binding)throw Error("GITHUB_RECONNECT");
          return token;
        });
        if(await activeGitHubGrant(pool,lease.userId,cfg)!==binding)throw Error("GITHUB_RECONNECT");
        return result;
      }
      const install=githubReadConfig(o.env);if(!install)throw Error("DISABLED");
      return executeGitHubRead(input,install);
    }
    const service=oauthServices.parse(input.action.split(".")[0]),cfg=settings(service,o.origin,o.keys);
    if(!cfg)throw Error("DISABLED");
    const oauth=grant(pool,lease.userId,o.ownerSub,c.sessionId,o.secret,cfg);
    return executeGoogleRead(input,()=>oauth.access());
  }
  async function executeChain(lease:Lease,c:z.infer<typeof storedApprovedRead>,credentialHash:string){
    if(!c.followUp||!approvedReadChain(c)||c.input.action!=="drive.list"&&c.input.action!=="github.commits")throw Error("EXTERNAL_READ_NOT_AUTHORIZED");
    const input=c.input,followUp=c.followUp;
    const nextSchema=z.union([z.object({action:z.literal("docs.get"),fileId:z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)}).strict(),
      z.object({action:z.literal("github.checks"),repo:z.string(),sha:z.string().regex(/^[0-9a-f]{40}$/)}).strict()]).nullable();
    const next=await chainStage(lease,c,credentialHash,1,input,async()=>resolveReadFollowUp(input,followUp,await readIntegration(lease,c,input)),v=>nextSchema.parse(v));
    if(!next)return {status:"CHAIN_TARGET_UNRESOLVED",first:input.action,followUp};
    if(next.action!==followUp||(next.action==="github.checks"&&(input.action!=="github.commits"||next.repo!==input.repo)))throw Error("EXTERNAL_READ_REVIEW_REQUIRED");
    const result=await chainStage(lease,c,credentialHash,2,next,async()=>boundedChainResult(next,await readIntegration(lease,c,next)),v=>v);
    return {status:"CHAIN_COMPLETE",first:input.action,followUp:next,result};
  }
  // A single turn-scoped permit covers static HTTPS extraction and optional
  // isolated rendering. A lost wake never starts a second page lookup.
  // Static reads use DNS-pinned HTTPS; the configured renderer enforces egress.
  async function permittedPageReads<T>(lease:Lease,c:Consent,credentialHash:string,trigger:BrowserTrigger,binding:string,work:()=>Promise<T>,query?:string){
    const browserRoute=route+"_BROWSER";
    const scope=await tx(pool,async db=>{
      const {rows:[control]}=await db.query<{dispatch_enabled:boolean}>(
        "SELECT dispatch_enabled FROM system_controls WHERE user_id=$1 FOR UPDATE",[lease.userId]);
      if(!control?.dispatch_enabled||!await queryAuthorized(db,lease,c,query)||
         await credential(db,lease.userId,c,o,true)!==credentialHash)return null;
      const {rows:[task]}=await db.query<{conversation_id:string}>(
        "SELECT conversation_id FROM tasks WHERE id=$1 AND user_id=$2 AND project_id IS NULL AND root_task_id IS NULL AND kind='CHAT'",[lease.taskId,lease.userId]);
      if(!task?.conversation_id||!await lockConversation(db,lease.userId,task.conversation_id))return null;
      const {rows:[live]}=await db.query(`SELECT id FROM tasks WHERE user_id=$1 AND id=$2
        AND status='RUNNING' AND lease_owner=$3 AND fence=$4 AND lease_until>clock_timestamp()
        AND cancel_requested_at IS NULL AND pause_requested_at IS NULL FOR UPDATE`,[lease.userId,lease.taskId,lease.worker,lease.taskFence]);
      if(!live)return null;
      const {rows:[permit]}=await db.query(`INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,status,expires_at)
        VALUES($1,$2,$3,$4,'PENDING',to_timestamp($5::float8/1000)) ON CONFLICT DO NOTHING RETURNING request_id`,
      [lease.userId,browserRoute,lease.taskId,binding,c.expiresAt]);
      if(!permit)return null;
      const {rows:[updated]}=await db.query<{version:number}>(`UPDATE tasks SET
        acceptance=acceptance||jsonb_build_object('chatBrowserActive',$3::text),version=version+1
        WHERE user_id=$1 AND id=$2 RETURNING version`,[lease.userId,lease.taskId,trigger]);
      if(!updated)throw Error("BROWSER_PROGRESS_MISSING");
      await appendConversationEvent(db,{userId:lease.userId,conversationId:task.conversation_id,eventType:"TASK_RUNNING",entityId:lease.taskId,entityVersion:updated.version});
      return task.conversation_id;
    });
    if(!scope)return null;
    try{return await work();}finally{
      await tx(pool,async db=>{
        if(!await lockConversation(db,lease.userId,scope))return;
        const {rows:[updated]}=await db.query<{version:number}>(`UPDATE tasks SET
          acceptance=acceptance-'chatBrowserActive',version=version+1 WHERE user_id=$1 AND id=$2
          AND status='RUNNING' AND lease_owner=$3 AND fence=$4 RETURNING version`,[lease.userId,lease.taskId,lease.worker,lease.taskFence]);
        if(updated)await appendConversationEvent(db,{userId:lease.userId,conversationId:scope,eventType:"TASK_RUNNING",entityId:lease.taskId,entityVersion:updated.version});
        await db.query(`UPDATE api_idempotency SET status='CONFIRMED' WHERE user_id=$1 AND route_key=$2
          AND request_id=$3 AND payload_hash=$4 AND status='PENDING'`,[lease.userId,browserRoute,lease.taskId,binding]);
      });
    }
  }
  async function browse(lease:Lease,c:Consent,credentialHash:string,url:string,trigger:BrowserTrigger,query?:string,goal?:PublicBrowserGoal){
    if(!publicPageEnabled(o.env)||!publicPageTarget(url))return {status:"UNAVAILABLE" as const};
    const binding=hash(JSON.stringify(goal?[url,trigger,c,goal]:[url,trigger,c]));
    return await permittedPageReads(lease,c,credentialHash,trigger,binding,async()=>{
      const started=performance.now();
      logEvent({requestId:lease.taskId,event:"chat.browser.read",outcome:"STARTED"});
      const page=await pageEvidence(url,o.env,undefined,undefined,true,goal);
      logEvent({requestId:lease.taskId,event:"chat.browser.read",outcome:"coverage" in page?page.coverage:page.status,
        durationMs:Math.round(performance.now()-started)});
      return page;
    },query)??{status:"UNAVAILABLE" as const};
  }
  async function browseResearch(lease:Lease,c:Consent,credentialHash:string,urls:string[],trigger:BrowserTrigger,searchQuery:string,query?:string,goal?:PublicBrowserGoal){
    if(!publicPageEnabled(o.env)||!urls.length)return null;
    const binding=hash(JSON.stringify(["RESEARCH_BATCH_V1",urls,trigger,c,goal??null]));
    return permittedPageReads(lease,c,credentialHash,trigger,binding,async()=>{
      const started=performance.now();
      logEvent({requestId:lease.taskId,event:"chat.browser.read",outcome:"RESEARCH_STARTED"});
      const result=await readResearchSources(urls,o.env,searchQuery,goal);
      for(const page of result.pages)logEvent({requestId:lease.taskId,event:"chat.browser.read",outcome:page.status});
      if(result.rendered)logEvent({requestId:lease.taskId,event:"chat.browser.read",outcome:"coverage" in result.rendered?result.rendered.coverage:result.rendered.status});
      logEvent({requestId:lease.taskId,event:"chat.browser.read",outcome:"RESEARCH_COMPLETE",durationMs:Math.round(performance.now()-started)});
      return result;
    },query);
  }
  async function execute(lease:Lease,c:Consent,queryOverride?:string,mode?:ResearchMode,locality?:string):Promise<Receipt>{
    if(lease.projectId!==null||!allowsExternalRead(c,o)||mode&&c.input.action!=="web.publicSearch"||locality&&(c.input.action!=="web.publicSearch"||mode!=="LOCATE_PLACES"||publicSearchLocality(queryOverride??c.input.query,locality)!==locality))throw Error("EXTERNAL_READ_NOT_AUTHORIZED");
    const consentHash=hash(JSON.stringify(c));
    const paramsHash=readPayloadHash(c,queryOverride,mode,locality);
    const claim=await tx(pool,async db=>{
      const {rows:[control]}=await db.query<{dispatch_enabled:boolean}>("SELECT dispatch_enabled FROM system_controls WHERE user_id=$1 FOR UPDATE",[lease.userId]);
      if(!control?.dispatch_enabled)throw Error("EXTERNAL_READ_NOT_AUTHORIZED");
      const {rows:[task]}=await db.query<{value:unknown}>("SELECT acceptance->'externalRead' AS value FROM tasks WHERE user_id=$1 AND id=$2 AND kind='CHAT' AND project_id IS NULL AND status='RUNNING' AND lease_owner=$3 AND fence=$4 AND lease_until>clock_timestamp() AND cancel_requested_at IS NULL AND pause_requested_at IS NULL FOR UPDATE",[lease.userId,lease.taskId,lease.worker,lease.taskFence]);
      if(!task||hash(JSON.stringify(storedExternalConsent.parse(task.value)))!==consentHash)throw Error("EXTERNAL_READ_NOT_AUTHORIZED");
      const credentialHash=await credential(db,lease.userId,c,o,true);
      if(!credentialHash||!await queryAuthorized(db,lease,c,queryOverride))throw Error("EXTERNAL_READ_NOT_AUTHORIZED");
      const {rows:[prior]}=await db.query<{payload_hash:string;status:string;response_ref:string|null}>("SELECT payload_hash,status,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3",[lease.userId,route,lease.taskId]);
      if(prior){
        if(prior.payload_hash!==paramsHash)throw Error("EXTERNAL_READ_REVIEW_REQUIRED");
        // Only the web search has a second durable, cost-bound idempotency
        // fence. It can read or start that exact operation after a lost wake.
        if((c.input.action==="web.publicSearch"||"followUp" in c&&c.followUp)&&prior.status==="PENDING")
          return {kind:"CLAIMED" as const,credentialHash};
        if(prior.status!=="CONFIRMED"||!prior.response_ref)throw Error("EXTERNAL_READ_REVIEW_REQUIRED");
        const saved=decodeReceipt(c,{payload_hash:prior.payload_hash,response_ref:prior.response_ref});
        if(!saved||saved.credentialHash!==credentialHash||(saved.query??(c.input.action==="web.publicSearch"?c.input.query:undefined))!==(queryOverride??(c.input.action==="web.publicSearch"?c.input.query:undefined)))throw Error("EXTERNAL_READ_REVIEW_REQUIRED");
        return {kind:"REPLAY" as const,receipt:{...saved,consent:c}};
      }
      const {rows:[count]}=await db.query<{n:number}>("SELECT count(*)::int AS n FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND created_at>clock_timestamp()-interval '1 minute'",[lease.userId,route]);
      if(!count||count.n>=5)throw Error("EXTERNAL_READ_RATE_LIMIT");
      await db.query("INSERT INTO api_idempotency(user_id,route_key,request_id,payload_hash,status,expires_at) VALUES($1,$2,$3,$4,'PENDING',to_timestamp($5::float8/1000))",[lease.userId,route,lease.taskId,paramsHash,c.expiresAt]);
      return {kind:"CLAIMED" as const,credentialHash};
    });
    if(claim.kind==="REPLAY")return claim.receipt;
    try{
      if(await credential(pool,lease.userId,c,o)!==claim.credentialHash||!await queryAuthorized(pool,lease,c,queryOverride))throw Error("EXTERNAL_READ_NOT_AUTHORIZED");
      const {rows:[allowed]}=await pool.query("SELECT t.id FROM tasks t JOIN system_controls c ON c.user_id=t.user_id AND c.dispatch_enabled WHERE t.user_id=$1 AND t.id=$2 AND t.status='RUNNING' AND t.lease_owner=$3 AND t.fence=$4 AND t.lease_until>clock_timestamp() AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL",[lease.userId,lease.taskId,lease.worker,lease.taskFence]);
      if(!allowed)throw Error("EXTERNAL_READ_NOT_AUTHORIZED");
      let result:unknown;
      if("followUp" in c&&c.followUp){
        result=await executeChain(lease,c,claim.credentialHash);
      }else if(c.input.action==="web.publicPage"){
        result=await browse(lease,c,claim.credentialHash,c.input.url,"PAGE_REQUESTED");
      }else if(c.input.action==="web.publicSearch"){
        const cfg=o.search&&nativeChatSearchConfig(o.search.modelId,o.env);
        if(!cfg||!o.search)throw Error("EXTERNAL_READ_NOT_AUTHORIZED");
        // One durable search per chat turn, including worker recovery.
        const digest=hash("public-search:chat:v1:"+lease.taskId);
        const searchId=digest.slice(0,8)+"-"+digest.slice(8,12)+"-4"+digest.slice(13,16)+"-8"+digest.slice(17,20)+"-"+digest.slice(20,32);
        const searchQuery=queryOverride??c.input.query;
        try{
          const {rows:[stamp]}=await pool.query<{created_at:Date}>(
            "SELECT created_at FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3",
            [lease.userId,route,lease.taskId]);
          const clock=localClock(searchQuery,stamp?.created_at);
          const timed=assertPublicSearchQuery(searchQuery+" ("+clock+")");
          const ctx={user:lease.userId,pool,session:c.sessionId,secret:o.secret,gateway:cfg,limits:o.search.limits,parentChat:{taskId:lease.taskId,worker:lease.worker,fence:lease.taskFence}};
          await executeFromChat(ctx,timed.ok?timed.query:searchQuery,searchId,c.expiresAt);
          const [row]=await recent(pool,lease.userId,searchId);
          const evidence=row?.status==="COMPLETED"?await sources(pool,lease.userId,searchId):null;
          const links=evidence?.status==="SOURCES_AVAILABLE"?evidence.sources.filter(s=>s.url.length<=640).slice(0,5):[];
          const verified=z.object({synthesis:z.object({status:z.literal("CITED"),claims:claimReviews})}).safeParse(evidence);
          const excerpts=verified.success?verified.data.synthesis.claims.flatMap(item=>
            item.proof&&links.some(link=>link.url===item.proof?.url)?[{url:item.proof.url,text:item.text}]:[]).slice(0,3):[];
          const approvedHosts=(o.env.AION_SEARCH_OFFICIAL_HOSTS??"").split(",").map(x=>x.trim()).filter(Boolean);
          // Cited synthesis is secondary evidence, never a verbatim source excerpt.
          const cited=z.object({synthesis:z.object({status:z.literal("CITED"),text:z.string().min(1),
            sources:z.array(z.object({url:z.string()})).min(1)})}).safeParse(evidence);
          const summary=cited.success&&cited.data.synthesis.sources.every(s=>links.some(l=>l.url===s.url))
            ?cited.data.synthesis.text.slice(0,1800):undefined;
          const settledNoResults=row?.status==="FAILED"&&row.failureCode==="NO_RESULTS"||row?.status==="COMPLETED"&&links.length===0;
          const evidenceNeed={summary:!!summary,hasExcerpts:excerpts.length>0};
          const evidenceMode=mode??(!summary||!excerpts.length?"VERIFY_DETAILS":undefined);
          const follow=chooseResearchPage(links,evidenceMode,evidenceNeed,approvedHosts);
          const goal=mode==="LOCATE_PLACES"?{kind:"LOCATE_PLACES" as const,query:searchQuery,...(locality?{locality}:{})}:undefined;
          const targets=chooseResearchPages(links,evidenceMode,evidenceNeed,approvedHosts);
          const batch=follow&&mode!=="INSPECT_PAGE"&&targets.length?
            await browseResearch(lease,c,claim.credentialHash,targets,follow.trigger,searchQuery,queryOverride,goal).catch(()=>null):null;
          const page=batch?.rendered??(follow&&mode==="INSPECT_PAGE"&&publicPageEnabled(o.env)?
            await browse(lease,c,claim.credentialHash,follow.url,follow.trigger,queryOverride,goal).catch(()=>({status:"UNAVAILABLE" as const})):undefined);
          // Preserve the actual observed pages before trimming repeated search
          // summaries. The model gets real excerpts, not another speculative answer.
          const researchPages=batch?.pages.map(p=>({...p,...(p.excerpt?{excerpt:p.excerpt.slice(0,850),coverage:p.excerpt.length>850?"EXCERPT_ONLY":p.coverage}:{})}));
          const snapshot={status:"SOURCES_AVAILABLE",query:searchQuery,receiptId:searchId,searchedAt:evidence?.status==="SOURCES_AVAILABLE"?evidence.searchedAt:null,
            clock,sources:links,excerpts,...(summary?{summary}:{}),...(page?{page}:{}),...(researchPages?.length?{researchPages}:{})};
          const oversized=()=>Buffer.byteLength(JSON.stringify(snapshot))>5800;
          if(oversized())delete snapshot.summary;
          while(oversized()&&excerpts.length)excerpts.pop();
          if(snapshot.researchPages){
            while(oversized()&&snapshot.researchPages.some(p=>p.excerpt&&p.excerpt.length>400)){
              const p=snapshot.researchPages.find(p=>p.excerpt&&p.excerpt.length>400)!;p.excerpt=p.excerpt!.slice(0,400);p.coverage="EXCERPT_ONLY";
            }
          }
          if(!snapshot.researchPages)while(oversized()&&links.length>1)links.pop();
          // Prefer actual browser evidence. A clipped synthesis or extra
          // citations must not silently discard the page the user waited for.
          if(oversized()&&snapshot.page&&"excerpt" in snapshot.page){
            const clipped={...snapshot.page,excerpt:snapshot.page.excerpt.slice(0,1000)};
            if("observedLinks" in clipped)delete clipped.observedLinks;
            if("observedFormFields" in clipped)delete clipped.observedFormFields;
            snapshot.page=clipped;
          }
          if(oversized())delete snapshot.page;
          if(oversized()&&snapshot.researchPages){
            for(const p of snapshot.researchPages){if(oversized()&&p.excerpt){p.excerpt=p.excerpt.slice(0,180);p.coverage="EXCERPT_ONLY";}}
            while(oversized()&&links.length>1)links.pop();
            while(oversized()&&snapshot.researchPages.length>1){
              const failed=snapshot.researchPages.findIndex(p=>p.status!=="READ");
              snapshot.researchPages.splice(failed<0?snapshot.researchPages.length-1:failed,1);
            }
          }
          const localLink=mode==="LOCATE_PLACES"&&settledNoResults?localSearchLink(searchQuery):null;
          result=evidence?.status==="SOURCES_AVAILABLE"&&links.length
            ?snapshot
            :{status:row?.failureCode??(row?.status==="COMPLETED"?"SEARCH_RESULT_UNAVAILABLE":"SEARCH_OUTCOME_UNCERTAIN"),receiptId:searchId,...(page?{page}:{}),...(localLink?{unverifiedSearchLink:localLink}:{})};
        }catch(error){
          const code=publicSearchFailureCode.safeParse(error instanceof Error?error.message:null);
          result={status:code.success?code.data:"SEARCH_OUTCOME_UNCERTAIN",query:searchQuery,receiptId:searchId};
        }
      }else if(c.input.action==="github.publicSnapshot"||c.input.action==="github.repositorySnapshot"){
        const linkCfg=c.input.action==="github.repositorySnapshot"&&claim.credentialHash!==hash("PUBLIC_GITHUB_NO_CREDENTIAL")
          ?githubLinkConfig(o.origin,o.keys,o.env):null;
        const load=linkCfg?
          permittedGitHubSnapshot(c.input.repo,()=>linkedGitHub(pool,lease.userId,c.sessionId,o.secret,linkCfg).access(),c.input.file):
          publicGitHubSnapshot(c.input.repo,c.input.file);
        result=await load.catch(()=>({status:"UNAVAILABLE",message:"GitHub não retornou a fonte autorizada solicitada. Não afirme que leu o código."}));

      }else if(c.input.action.startsWith("github.")){
        result=await readIntegration(lease,c,c.input);
      }else{
        const service=oauthServices.parse(c.input.action.split(".")[0]),cfg=settings(service,o.origin,o.keys);
        if(!cfg)throw Error("DISABLED");
        const oauth=grant(pool,lease.userId,o.ownerSub,c.sessionId,o.secret,cfg);
        result=await executeGoogleRead(c.input,()=>oauth.access());
      }
      let text=JSON.stringify({action:c.input.action,trust:"UNTRUSTED_EXTERNAL_DATA",result});
      if(Buffer.byteLength(text,"utf8")>6000)text=JSON.stringify({action:c.input.action,trust:"UNTRUSTED_EXTERNAL_DATA",error:"RESULT_LIMIT_EXCEEDED",hint:"Narrow the authorized read."});
      const receipt={text,hash:hash(text),credentialHash:claim.credentialHash,...(queryOverride?{query:queryOverride}:{}),...(mode?{researchMode:mode}:{}),...(locality?{locality}:{})};
      await tx(pool,async db=>{
        const {rows:[task]}=await db.query("SELECT id FROM tasks WHERE user_id=$1 AND id=$2 AND status='RUNNING' AND lease_owner=$3 AND fence=$4 AND lease_until>clock_timestamp() AND cancel_requested_at IS NULL AND pause_requested_at IS NULL FOR UPDATE",[lease.userId,lease.taskId,lease.worker,lease.taskFence]);
        if(!task||await credential(db,lease.userId,c,o,true)!==claim.credentialHash||!await queryAuthorized(db,lease,c,queryOverride))throw Error("EXTERNAL_READ_REVIEW_REQUIRED");
        const {rows}=await db.query("UPDATE api_idempotency SET status='CONFIRMED',response_ref=$5 WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND payload_hash=$4 AND status='PENDING' RETURNING request_id",[lease.userId,route,lease.taskId,paramsHash,JSON.stringify(receipt)]);
        if(!rows.length)throw Error("EXTERNAL_READ_RECEIPT_CONFLICT");
        await db.query("INSERT INTO audit_events(user_id,actor_type,event_type,resource_type,resource_id,safe_metadata,occurred_at) VALUES($1,'SYSTEM','EXTERNAL_CHAT_READ_CONFIRMED','TASK',$2,$3::jsonb,clock_timestamp())",[lease.userId,lease.taskId,JSON.stringify({action:c.input.action,paramsHash,resultHash:receipt.hash})]);
      });
      return {...receipt,consent:c};
    }catch{
      await pool.query("UPDATE api_idempotency SET status='UNCERTAIN' WHERE user_id=$1 AND route_key=$2 AND request_id=$3 AND status='PENDING'",[lease.userId,route,lease.taskId]).catch(()=>undefined);
      throw Error("EXTERNAL_READ_REVIEW_REQUIRED");
    }
  }
  return {execute,authorize,investigationScope,readInvestigation};
}
/**
 * Opens the confirmed private external reference behind a chat task for the
 * export flow (Fases 02-03). This is the SAME access policy as the live read
 * path, re-applied at export time — nothing is opened on stored trust alone:
 * - no stored consent for the task -> null (the answer carries no reference);
 * - the receipt must still be the CONFIRMED idempotency record bound to the
 *   exact stored consent (payload hash) with an intact result hash;
 * - the credential that produced the receipt must still be the live one
 *   (same check as authorize(): consent unexpired, session alive and
 *   unrevoked, credential present and unrevoked, feature flags on).
 * Any doubt throws EXPORT_REFERENCE_UNAVAILABLE: the export fails closed
 * instead of shipping private external content on a stale authorization,
 * and instead of silently dropping the reference.
 */
export async function openExternalReferenceForExport(db:Pick<AuthPool,"query">,userId:string,taskId:string,o:Options){
  const consent=await readExternalConsent(db,userId,taskId);
  if(!consent||consent.input.action==="web.publicSearch")return null;
  const paramsHash=hash(JSON.stringify(consent));
  const {rows:[row]}=await db.query<{payload_hash:string;status:string;response_ref:string|null}>(
    "SELECT payload_hash,status,response_ref FROM api_idempotency WHERE user_id=$1 AND route_key=$2 AND request_id=$3",
    [userId,route,taskId]);
  if(!row||row.payload_hash!==paramsHash||row.status!=="CONFIRMED"||!row.response_ref)
    throw Error("EXPORT_REFERENCE_UNAVAILABLE");
  let saved:{text:string;hash:string;credentialHash:string};
  try{
    saved=z.object({text:z.string().max(6000),hash:z.string().length(64),credentialHash:z.string().length(64)}).strict()
      .parse(JSON.parse(row.response_ref));
  }catch{throw Error("EXPORT_REFERENCE_UNAVAILABLE");}
  if(hash(saved.text)!==saved.hash)throw Error("EXPORT_REFERENCE_UNAVAILABLE");
  const current=await credential(db,userId,consent,o,true);
  if(!current||current!==saved.credentialHash)throw Error("EXPORT_REFERENCE_UNAVAILABLE");
  return {action:consent.input.action,text:saved.text,hash:saved.hash};
}

/** Reopen a settled public search visible to a chat step, never repeat the read.
 * The digest comes from the settled worker's input manifest, not the model.
 * Existing receipt TTL and session revocation still apply. */
export async function openMissionSearchEvidence(db:Pick<AuthPool,"query">,userId:string,taskId:string,expectedHash:string,lock=false){
  const {rows:[row]}=await db.query<{value:unknown;payload_hash:string;response_ref:string}>(`
    SELECT t.acceptance->'externalRead' AS value,r.payload_hash,r.response_ref
    FROM tasks t JOIN api_idempotency r
      ON r.user_id=t.user_id AND r.request_id=t.id::text AND r.route_key=$3
      AND r.status='CONFIRMED' AND r.expires_at>clock_timestamp()
    JOIN sessions s ON s.id::text=t.acceptance->'externalRead'->>'sessionId'
      AND s.user_id=t.user_id AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    WHERE t.user_id=$1 AND t.id=$2 AND t.kind='CHAT' AND t.project_id IS NULL
      AND t.root_task_id IS NULL AND t.status IN ('RUNNING','RECONCILING','COMPLETED')
      AND t.cancel_requested_at IS NULL
    ${lock?"FOR SHARE OF r,s":""}`,[userId,taskId,route]);
  if(!row)return null;
  const consent=storedSearchRead.safeParse(row.value);
  if(!consent.success||consent.data.expiresAt<=Date.now())return null;
  const saved=confirmedSearchReceipt(consent.data,row);
  return saved?.hash===expectedHash?saved.text:null;
}
type FullExternalChatRuntime=ReturnType<typeof makeExternalChatRuntime>;
export type ExternalChatRuntime=Pick<FullExternalChatRuntime,"execute"|"authorize">&Partial<Pick<FullExternalChatRuntime,"investigationScope"|"readInvestigation">>;
