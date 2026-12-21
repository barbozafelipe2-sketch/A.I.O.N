import {productionFeature} from "../config/production-feature.js";
import { createHash, createSign } from "node:crypto";
import { z } from "zod";
import {githubFileTarget} from "../../shared/contracts/github-audit.js";
import type { GoogleApiTransport } from "./workspace/google-api.js";
import { GoogleApiError, canonicalInstant } from "./workspace/google-api.js";
import { listGmailMessages,getGmailMessage } from "./workspace/gmail.js";
import { listCalendarEvents } from "./workspace/calendar.js";
import { listContacts,getContact } from "./workspace/contacts.js";
import { listGitHubIssues,getGitHubPull,projectRepo,buildCreateIssueRequest,githubWriteAllowlistFromEnv,githubWriteAllowed,type GitHubTransport } from "./github/github.js";
import type { OAuthService } from "./workspace/oauth.js";

const tokenString=z.string().min(1).max(8192);
const page=z.string().min(1).max(512).optional();
const fileId=z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const repoName=z.string().regex(/^[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)
  .refine(s=>!s.endsWith("/.")&&!s.endsWith("/.."));
const githubRepo=z.object({repo:repoName});
const paging={page:z.number().int().min(1).max(1000).default(1),perPage:z.number().int().min(1).max(50).default(20)};
const windowSchema=z.object({timeMin:canonicalInstant,timeMax:canonicalInstant,maxResults:z.number().int().min(1).max(100).default(50),pageToken:page});
export const integrationReadInput=z.discriminatedUnion("action",[
  z.object({action:z.literal("gmail.list"),query:z.string().max(256).optional(),maxResults:z.number().int().min(1).max(50).default(20),pageToken:page}).strict(),
  z.object({action:z.literal("gmail.get"),messageId:fileId}).strict(),
  windowSchema.extend({action:z.literal("calendar.list")}).strict(),
  z.object({action:z.literal("contacts.list"),pageSize:z.number().int().min(1).max(100).default(50),pageToken:page}).strict(),
  z.object({action:z.literal("contacts.get"),resourceName:z.string().regex(/^people\/[A-Za-z0-9_-]{1,128}$/)}).strict(),
  z.object({action:z.literal("drive.list"),name:z.string().trim().max(120).optional(),pageToken:page}).strict(),
  z.object({action:z.literal("docs.get"),fileId}).strict(),
  z.object({action:z.literal("sheets.get"),fileId,range:z.string().min(1).max(200)}).strict(),
  githubRepo.extend({action:z.literal("github.publicSnapshot"),file:githubFileTarget.optional()}).strict(),
  githubRepo.extend({action:z.literal("github.repositorySnapshot"),file:githubFileTarget.optional()}).strict(),
  z.object({action:z.literal("github.repos"),...paging}).strict(),
  githubRepo.extend({action:z.literal("github.issues"),state:z.enum(["open","closed","all"]).default("open"),...paging}).strict(),
  githubRepo.extend({action:z.literal("github.pull"),number:z.number().int().positive().max(2147483647)}).strict(),
  githubRepo.extend({action:z.literal("github.commits"),...paging}).strict(),
  githubRepo.extend({action:z.literal("github.checks"),sha:z.string().regex(/^[a-f0-9]{40}$/i)}).strict(),
]);
export type IntegrationReadInput=z.infer<typeof integrationReadInput>;

export class IntegrationReadError extends Error {
  constructor(readonly code:"DISABLED"|"DENIED"|"RATE_LIMIT"|"NOT_FOUND"|"UNAVAILABLE"|"INVALID_RESPONSE"|"INVALID_INPUT"|"RECONNECT"){super(code);}
}

async function boundedJson(response:Response,max=2_000_000):Promise<unknown>{
  const reader=response.body?.getReader();
  if(!reader)throw new IntegrationReadError("INVALID_RESPONSE");
  const chunks:Uint8Array[]=[];let total=0;
  try{
    for(;;){const part=await reader.read();if(part.done)break;
      total+=part.value.byteLength;
      if(total>max)throw new IntegrationReadError("INVALID_RESPONSE");
      chunks.push(part.value);
    }
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))) as unknown;
  }catch(e){if(e instanceof IntegrationReadError)throw e;throw new IntegrationReadError("INVALID_RESPONSE");}
  finally{await reader.cancel().catch(()=>undefined);reader.releaseLock();}
}

export async function requestJson(url:URL,init:RequestInit):Promise<{status:number;body:unknown}>{
  let response:Response;
  try{response=await fetch(url,{...init,redirect:"error",signal:AbortSignal.timeout(10000)});}
  catch{throw new IntegrationReadError("UNAVAILABLE");}
  if(!response.ok){await response.body?.cancel().catch(()=>undefined);return {status:response.status,body:null};}
  return {status:response.status,body:await boundedJson(response)};
}
export function checked(result:{status:number;body:unknown}){
  if(result.status>=200&&result.status<300)return result.body;
  if(result.status===429)throw new IntegrationReadError("RATE_LIMIT");
  if(result.status===401||result.status===403)throw new IntegrationReadError("DENIED");
  if(result.status===404)throw new IntegrationReadError("NOT_FOUND");
  if(result.status>=500)throw new IntegrationReadError("UNAVAILABLE");
  throw new IntegrationReadError("INVALID_RESPONSE");
}
export function buildUrl(origin:string,path:string,query?:Record<string,string>){
  const url=new URL("/"+path,origin);
  if(url.origin!==origin||url.pathname!=="/"+path||url.search||url.hash)throw new IntegrationReadError("DENIED");
  for(const [key,value] of Object.entries(query??{}))url.searchParams.set(key,value);
  return url;
}
const googleHosts:Record<OAuthService,string>={
  drive:"https://www.googleapis.com",docs:"https://docs.googleapis.com",sheets:"https://sheets.googleapis.com",
  gmail:"https://gmail.googleapis.com",calendar:"https://www.googleapis.com",contacts:"https://people.googleapis.com",
};
export function makeGoogleReadTransport(service:"gmail"|"calendar"|"contacts",access:()=>Promise<string>):GoogleApiTransport{
  return {async request(input){
    if(input.service!==service||input.method!=="GET"||input.body!==undefined)throw new IntegrationReadError("DENIED");
    const allowed=service==="gmail"?/^gmail\/v1\/users\/me\/messages(?:\/[A-Za-z0-9_-]+)?$/:
      service==="calendar"?/^calendar\/v3\/calendars\/primary\/events$/:
      /^v1\/people\/(?:me\/connections|[A-Za-z0-9_-]{1,128})$/;
    if(!allowed.test(input.path))throw new IntegrationReadError("DENIED");
    const url=buildUrl(googleHosts[service],input.path,input.query);
    return requestJson(url,{method:"GET",headers:{authorization:"Bearer "+tokenString.parse(await access()),accept:"application/json"}});
  }};
}
const driveFiles=z.object({files:z.array(z.object({id:fileId,name:z.string().max(1024),mimeType:z.string().max(256),
  modifiedTime:z.string().optional() })).max(100).optional(),nextPageToken:z.string().max(512).optional(),
  incompleteSearch:z.boolean().optional()});
const spreadsheet=z.object({range:z.string().max(512),values:z.array(z.array(z.union([z.string().max(10000),z.number(),z.boolean(),z.null()])).max(256)).max(2000).optional()});
const docBody=z.object({content:z.array(z.unknown()).max(10000)});
const tabList=z.array(z.unknown()).max(256);
const document=z.object({documentId:fileId,title:z.string().max(1024),body:docBody.optional(),tabs:tabList.optional()});
const documentTab=z.object({title:z.string().max(1024).optional(),documentTab:z.object({body:docBody}),childTabs:tabList.optional()});
function projectDocument(raw:unknown,expectedId:string){
  const doc=document.parse(raw);
  if(doc.documentId!==expectedId)throw new IntegrationReadError("INVALID_RESPONSE");
  let text="",truncated=false;
  function append(value:string){
    const remaining=100000-text.length;
    if(value.length<=remaining){text+=value;return;}
    truncated=true;
    const last=value.charCodeAt(remaining-1);
    text+=value.slice(0,last>=0xd800&&last<=0xdbff?remaining-1:remaining);
  }
  const walk=(value:unknown,depth=0)=>{
    if(depth>24){truncated=true;return;}
    if(Array.isArray(value)){for(const item of value){if(truncated)break;walk(item,depth+1);}return;}
    if(!value||typeof value!=="object")return;
    const node=value as Record<string,unknown>,run=node.textRun as {content?:unknown}|undefined;
    if(typeof run?.content==="string"){
      append(run.content);
    }
    // Only structural body children, not arbitrary provider-supplied fields.
    for(const key of ["paragraph","elements","table","tableRows","tableCells","content","tableOfContents"]){
      if(truncated)break;
      if(Object.hasOwn(node,key))walk(node[key],depth+1);
    }
  };
  let visited=0;
  function visitTabs(tabs:unknown[],depth:number){
    for(const rawTab of tabs){
      if(truncated)return;
      if(depth>8||++visited>256){truncated=true;return;}
      const tab=documentTab.parse(rawTab);
      if(visited>1)append("\n\n");
      if(tab.title&&!truncated)append(tab.title+"\n");
      if(!truncated)walk(tab.documentTab.body.content);
      if(tab.childTabs)visitTabs(tab.childTabs,depth+1);
    }
  }
  if(doc.tabs?.length)visitTabs(doc.tabs,0);
  else if(doc.body)walk(doc.body.content);
  else throw new IntegrationReadError("INVALID_RESPONSE");
  return {id:doc.documentId,title:doc.title,text,truncated};
}
export async function executeGoogleRead(input:IntegrationReadInput,access:()=>Promise<string>):Promise<unknown>{
  if(input.action==="gmail.list")return listGmailMessages(makeGoogleReadTransport("gmail",access),input);
  if(input.action==="gmail.get")return getGmailMessage(makeGoogleReadTransport("gmail",access),input.messageId);
  if(input.action==="calendar.list"){
    const duration=Date.parse(input.timeMax)-Date.parse(input.timeMin);
    if(duration<=0||duration>366*86400000)throw new IntegrationReadError("INVALID_INPUT");
    return listCalendarEvents(makeGoogleReadTransport("calendar",access),input);
  }
  if(input.action==="contacts.list")return listContacts(makeGoogleReadTransport("contacts",access),input);
  if(input.action==="contacts.get")return getContact(makeGoogleReadTransport("contacts",access),input.resourceName);
  const get=async(service:OAuthService,path:string,query?:Record<string,string>)=>checked(await requestJson(buildUrl(googleHosts[service],path,query),
    {method:"GET",headers:{authorization:"Bearer "+tokenString.parse(await access()),accept:"application/json"}}));
  if(input.action==="drive.list"){
    const name=input.name?.replace(/\\/g,"\\\\").replace(/'/g,"\\'");
    return driveFiles.parse(await get("drive","drive/v3/files",{
      q:"trashed=false"+(name?" and name contains '"+name+"'":""),pageSize:"50",fields:"nextPageToken,incompleteSearch,files(id,name,mimeType,modifiedTime)",
      ...(input.pageToken?{pageToken:input.pageToken}:{})}));
  }
  if(input.action==="docs.get")return projectDocument(await get("docs","v1/documents/"+input.fileId,{includeTabsContent:"true"}),input.fileId);
  if(input.action==="sheets.get")return spreadsheet.parse(await get("sheets","v4/spreadsheets/"+input.fileId+"/values/"+encodeURIComponent(input.range),{valueRenderOption:"FORMATTED_VALUE"}));
  throw new IntegrationReadError("DENIED");
}

const githubOrigin="https://api.github.com";
const allowedRepoList=z.array(z.object({name:repoName,id:z.number().int().positive().safe()}).strict()).min(1).max(50)
  .refine(rows=>new Set(rows.map(r=>r.name.toLowerCase())).size===rows.length&&new Set(rows.map(r=>r.id)).size===rows.length);
export function githubReadConfig(env:Record<string,string|undefined>=process.env){
  if(!productionFeature(env,"AION_GITHUB_READ_ENABLED"))return null;
  const appId=env.AION_GITHUB_APP_ID,installation=env.AION_GITHUB_INSTALLATION_ID,pem=env.AION_GITHUB_PRIVATE_KEY;
  if(!appId||!/^\d{1,20}$/.test(appId)||!installation||!/^\d{1,20}$/.test(installation)||!pem||!env.AION_GITHUB_ALLOWED_REPOS)return null;
  const repos=allowedRepoList.parse(JSON.parse(env.AION_GITHUB_ALLOWED_REPOS));
  return {appId,installation,pem:pem.replace(/\\n/g,"\n"),repos};
}
type GitHubConfig=NonNullable<ReturnType<typeof githubReadConfig>>;
const ghHeaders={accept:"application/vnd.github+json","x-github-api-version":"2022-11-28"};
function appJwt(config:GitHubConfig){
  const now=Math.floor(Date.now()/1000),encode=(v:unknown)=>Buffer.from(JSON.stringify(v)).toString("base64url");
  const unsigned=encode({alg:"RS256",typ:"JWT"})+"."+encode({iat:now-30,exp:now+480,iss:config.appId});
  const signer=createSign("RSA-SHA256");signer.update(unsigned);signer.end();
  return unsigned+"."+signer.sign(config.pem).toString("base64url");
}
const permissions={
  "github.repos":{metadata:"read"},
  "github.issues":{metadata:"read",issues:"read"},
  "github.pull":{metadata:"read",pull_requests:"read"},
  "github.commits":{metadata:"read",contents:"read"},
  "github.checks":{metadata:"read",checks:"read"},
} as const;
/** User token is scoped by both the GitHub App installation and account.
 * Only typed, read-only requests constructed here can reach GitHub. */
export async function executeLinkedGitHubRead(input:IntegrationReadInput,access:()=>Promise<string>){
  if(!(input.action==="github.repos"||input.action==="github.issues"||input.action==="github.pull"||input.action==="github.commits"||input.action==="github.checks"))throw new IntegrationReadError("DENIED");
  const headers={...ghHeaders,authorization:"Bearer "+tokenString.parse(await access())};
  const get=async(path:string,query?:Record<string,string>)=>checked(await requestJson(buildUrl(githubOrigin,path,query),{method:"GET",headers}));
  if(input.action==="github.repos"){
    const data=z.object({installations:z.array(z.object({id:z.number().int().positive().safe()})).max(1),total_count:z.number().int().nonnegative()})
      .parse(await get("user/installations",{page:String(input.page),per_page:"1"}));
    const installation=data.installations[0];
    if(!installation)return {repositories:[],total:0,installationPage:input.page,installationCount:data.total_count,moreRepositories:false};
    const result=z.object({repositories:z.array(z.unknown()).max(50),total_count:z.number().int().nonnegative()})
      .parse(await get("user/installations/"+installation.id+"/repositories",{page:"1",per_page:String(input.perPage)}));
    return {repositories:result.repositories.map(projectRepo),total:result.total_count,installationPage:input.page,installationCount:data.total_count,moreRepositories:result.total_count>input.perPage};
  }
  const repo=input.repo,prefix="repos/"+repo+"/";
  const transport:GitHubTransport={async request(req){
    if(req.method!=="GET"||req.body!==undefined||!req.path.startsWith(prefix)||
      !/^(issues|pulls\/[1-9]\d*|commits|commits\/[a-f0-9]{40}\/check-runs)$/i.test(req.path.slice(prefix.length)))throw new IntegrationReadError("DENIED");
    return requestJson(buildUrl(githubOrigin,req.path,req.query),{method:"GET",headers});
  }};
  if(input.action==="github.issues")return listGitHubIssues(transport,repo,input);
  if(input.action==="github.pull")return getGitHubPull(transport,repo,input.number);
  if(input.action==="github.commits")return z.array(z.object({sha:z.string().regex(/^[a-f0-9]{40}$/i),commit:z.object({message:z.string().transform(s=>s.slice(0,4000)),author:z.object({date:z.string()}).nullable()})})).max(50)
    .parse(await get(prefix+"commits",{page:String(input.page),per_page:String(input.perPage)}));
  return z.object({total_count:z.number().int().nonnegative(),check_runs:z.array(z.object({id:z.number().int(),name:z.string().max(512),status:z.string().max(64),conclusion:z.string().max(64).nullable()})).max(100)})
    .parse(await get(prefix+"commits/"+input.sha+"/check-runs",{per_page:"100"}));
}
export async function executeGitHubRead(input:IntegrationReadInput,config:GitHubConfig){
  if(!input.action.startsWith("github."))throw new IntegrationReadError("DENIED");
  if(!(input.action==="github.repos"||input.action==="github.issues"||input.action==="github.pull"||input.action==="github.commits"||input.action==="github.checks"))throw new IntegrationReadError("DENIED");
  const repo=input.action==="github.repos"?null:config.repos.find(r=>r.name.toLowerCase()===input.repo.toLowerCase());
  if(input.action!=="github.repos"&&!repo)throw new IntegrationReadError("DENIED");
  const selected=repo?[repo]:config.repos;
  const requested=permissions[input.action];
  const raw=checked(await requestJson(buildUrl(githubOrigin,"app/installations/"+config.installation+"/access_tokens"),{
    method:"POST",headers:{...ghHeaders,authorization:"Bearer "+appJwt(config),"content-type":"application/json"},
    body:JSON.stringify({repository_ids:selected.map(r=>r.id),permissions:requested})}));
  const issued=z.object({token:tokenString,permissions:z.record(z.string(),z.string()),repositories:z.array(z.object({id:z.number().int(),full_name:z.string()})).max(50)}).parse(raw);
  const allowed=new Map(selected.map(r=>[r.id,r.name.toLowerCase()]));
  if(issued.repositories.length!==selected.length||issued.repositories.some(r=>allowed.get(r.id)!==r.full_name.toLowerCase())||
     Object.entries(issued.permissions).some(([key,value])=>value!=="read"||!Object.hasOwn(requested,key))||
     Object.keys(requested).some(key=>issued.permissions[key]!=="read"))throw new IntegrationReadError("DENIED");
  const prefix=repo?"repos/"+repo.name+"/":null;
  const transport:GitHubTransport={async request(req){
    if(req.method!=="GET"||req.body!==undefined||!(req.path==="installation/repositories"&&input.action==="github.repos"||
      prefix!==null&&req.path.startsWith(prefix)&&/^(issues|pulls\/[1-9]\d*|commits|commits\/[a-f0-9]{40}\/check-runs)$/i.test(req.path.slice(prefix.length))))throw new IntegrationReadError("DENIED");
    return requestJson(buildUrl(githubOrigin,req.path,req.query),{method:"GET",headers:{...ghHeaders,authorization:"Bearer "+issued.token}});
  }};
  if(input.action==="github.repos"){
    const data=z.object({repositories:z.array(z.unknown()).max(50),total_count:z.number().int().nonnegative()})
      .parse(checked(await transport.request({method:"GET",path:"installation/repositories",query:{page:String(input.page),per_page:String(input.perPage)}})));
    return {repositories:data.repositories.map(projectRepo).filter(r=>selected.some(s=>s.name.toLowerCase()===r.fullName.toLowerCase())),total:data.total_count};
  }
  if(!repo)throw new IntegrationReadError("DENIED");
  if(input.action==="github.issues")return listGitHubIssues(transport,repo.name,input);
  if(input.action==="github.pull")return getGitHubPull(transport,repo.name,input.number);
  if(input.action==="github.commits"){
    return z.array(z.object({sha:z.string().regex(/^[a-f0-9]{40}$/i),commit:z.object({message:z.string().transform(s=>s.slice(0,4000)),
      author:z.object({date:z.string()}).nullable()})})).max(50).parse(checked(await transport.request({method:"GET",path:prefix+"commits",query:{page:String(input.page),per_page:String(input.perPage)}})));
  }
  return z.object({total_count:z.number().int().nonnegative(),check_runs:z.array(z.object({id:z.number().int(),name:z.string().max(512),
    status:z.string().max(64),conclusion:z.string().max(64).nullable()})).max(100)}).parse(checked(await transport.request({
      method:"GET",path:prefix+"commits/"+input.sha+"/check-runs",query:{per_page:"100"}})));
}

/** Dedicated GitHub App token for one allowlisted repository and issue
 * creation only. No broad token, repository mutation or retry on ambiguity. */
export const githubAcceptedIssue=z.object({id:z.number().int().positive().safe(),node_id:z.string().min(1).max(512),
    number:z.number().int().positive().safe(),repository_url:z.string().max(512),pull_request:z.never().optional()});
type IssueIdentity=z.infer<typeof githubAcceptedIssue>;
async function issueRepoToken(repoName:string,env:Record<string,string|undefined>,issues:"read"|"write"){
  if(env.AION_MISSION_GITHUB_WRITE_ENABLED!=="1")throw new IntegrationReadError("DENIED");
  const config=githubReadConfig(env),allowlist=githubWriteAllowlistFromEnv(env);
  const repo=config?.repos.find(r=>r.name.toLowerCase()===repoName.toLowerCase());
  if(!config||!repo||!githubWriteAllowed(allowlist,repoName))throw new IntegrationReadError("DENIED");
  const requested={metadata:"read",issues};
  const raw=checked(await requestJson(buildUrl(githubOrigin,"app/installations/"+config.installation+"/access_tokens"),{
    method:"POST",headers:{...ghHeaders,authorization:"Bearer "+appJwt(config),"content-type":"application/json"},
    body:JSON.stringify({repository_ids:[repo.id],permissions:requested})}));
  const issued=z.object({token:tokenString,permissions:z.record(z.string(),z.string()),repositories:z.array(z.object({id:z.number().int(),full_name:z.string()})).length(1)}).parse(raw);
  if(issued.repositories[0]!.id!==repo.id||issued.repositories[0]!.full_name.toLowerCase()!==repo.name.toLowerCase()||
    issued.permissions.issues!==issues||issued.permissions.metadata!=="read"||Object.keys(issued.permissions).some(k=>!Object.hasOwn(requested,k)))throw new IntegrationReadError("DENIED");
  return {repo,headers:{...ghHeaders,authorization:"Bearer "+issued.token}};
}
async function verifyRemoteIssue(repo:{id:number;name:string},headers:Record<string,string>,issue:unknown,accepted:IssueIdentity){
  const request=buildCreateIssueRequest(repo.name,issue);
  const approved=z.object({title:z.string(),body:z.string().optional(),labels:z.array(z.string()).optional()}).strict().parse(request.body);
  const expectedRepo=buildUrl(githubOrigin,"repos/"+repo.name).toString().toLowerCase();
  if(accepted.repository_url.toLowerCase()!==expectedRepo)throw new IntegrationReadError("INVALID_RESPONSE");
  const rawIssue=checked(await requestJson(buildUrl(githubOrigin,request.path+"/"+accepted.number),{method:"GET",headers}));
  const found=githubAcceptedIssue.extend({title:z.string().max(256),body:z.string().max(16384).nullable(),
    labels:z.array(z.object({name:z.string().min(1).max(64)})).max(100)}).parse(rawIssue);
  const setKey=(values:string[])=>JSON.stringify([...new Set(values)].sort());
  if(found.id!==accepted.id||found.node_id!==accepted.node_id||found.number!==accepted.number||
    found.repository_url.toLowerCase()!==expectedRepo||found.title!==approved.title||
    (found.body??"")!==(approved.body??"")||setKey(found.labels.map(label=>label.name))!==setKey(approved.labels??[]))
    throw new IntegrationReadError("INVALID_RESPONSE");
  const responseHash=createHash("sha256").update(JSON.stringify({provider:"github",repositoryId:repo.id,issueId:found.id,
    nodeId:found.node_id,number:found.number,title:found.title,body:found.body??"",labels:setKey(found.labels.map(l=>l.name))}),"utf8").digest("hex");
  return {number:found.number,responseHash};
}
export async function readAcceptedGitHubIssue(repoName:string,issue:unknown,accepted:IssueIdentity,env:Record<string,string|undefined>){
  const {repo,headers}=await issueRepoToken(repoName,env,"read");
  return verifyRemoteIssue(repo,headers,issue,accepted);
}
export async function executeGitHubIssueWrite(repoName:string,issue:unknown,beforeEffect:()=>Promise<void>,env:Record<string,string|undefined>=process.env,
  onAccepted?:(accepted:IssueIdentity)=>Promise<void>){
  const {repo,headers}=await issueRepoToken(repoName,env,"write"),request=buildCreateIssueRequest(repo.name,issue);
  const expectedRepo=buildUrl(githubOrigin,"repos/"+repo.name).toString().toLowerCase();
  await beforeEffect();
  const response=await requestJson(buildUrl(githubOrigin,request.path),{method:"POST",headers:{...headers,"content-type":"application/json"},body:JSON.stringify(request.body)});
  const accepted=githubAcceptedIssue.parse(checked(response));
  if(accepted.repository_url.toLowerCase()!==expectedRepo)throw new IntegrationReadError("INVALID_RESPONSE");
  await onAccepted?.(accepted);
  return verifyRemoteIssue(repo,headers,issue,accepted);
}

export function integrationErrorCode(error:unknown):IntegrationReadError["code"]{
  if(error instanceof IntegrationReadError)return error.code;
  if(error instanceof GoogleApiError||error instanceof Error){
    const code="code" in error?error.code:error.message;
    if(code==="PERMISSION_DENIED")return "DENIED";
    if(code==="RECONNECT"||code==="WRONG_SCOPE")return "RECONNECT";
    if(code==="RATE_LIMIT"||code==="NOT_FOUND"||code==="UNAVAILABLE"||code==="INVALID_RESPONSE")return code;
  }
  return "INVALID_RESPONSE";
}
