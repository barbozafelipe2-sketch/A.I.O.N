import {createHash} from "node:crypto";
import {z} from "zod";

// GitHub integration (Fase 05). Same shape as the Google services: pure
// request builders + bounded projections around an injected transport.
// Tokens stay behind the Fase 05 credential foundation; nothing here reads
// env, stores secrets or performs network I/O. Issue creation is a builder
// only — dispatch stays an effect behind the caller's journal/approval flow.

export type GitHubRequest={method:"GET"|"POST";path:string;query?:Record<string,string>;body?:unknown};
export type GitHubTransport={request(input:GitHubRequest):Promise<{status:number;body:unknown}>};

export class GitHubIntegrationError extends Error{
  constructor(readonly code:"PERMISSION_DENIED"|"NOT_FOUND"|"RATE_LIMIT"|"UNAVAILABLE"|"INVALID_RESPONSE"){super(code);}
}
async function callGitHub<T>(transport:GitHubTransport,request:GitHubRequest,project:(body:unknown)=>T):Promise<T>{
  const response=await transport.request(request);
  if(response.status<200||response.status>=300){
    if(response.status===401||response.status===403)throw new GitHubIntegrationError("PERMISSION_DENIED");
    if(response.status===404)throw new GitHubIntegrationError("NOT_FOUND");
    if(response.status===429)throw new GitHubIntegrationError("RATE_LIMIT");
    if(response.status>=500)throw new GitHubIntegrationError("UNAVAILABLE");
    throw new GitHubIntegrationError("INVALID_RESPONSE");
  }
  try{return project(response.body);}
  catch{throw new GitHubIntegrationError("INVALID_RESPONSE");}
}

const ownerRepo=z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/);
const bounded=(max:number)=>z.string().transform(s=>s.replace(/[\u0000-\u001f\u007f]/g," ").slice(0,max));
const canonical=(value:string):string|null=>{const e=Date.parse(value);return Number.isFinite(e)?new Date(e).toISOString():null;};

export function buildListReposRequest(input:{page?:number;perPage?:number}={}):GitHubRequest{
  return {method:"GET",path:"user/repos",query:{sort:"updated",direction:"desc",
    page:String(Math.max(input.page??1,1)),per_page:String(Math.min(Math.max(input.perPage??30,1),100))}};
}
export function buildListIssuesRequest(repo:string,input:{state?:"open"|"closed"|"all";page?:number;perPage?:number}={}):GitHubRequest{
  return {method:"GET",path:`repos/${ownerRepo.parse(repo)}/issues`,query:{state:input.state??"open",
    page:String(Math.max(input.page??1,1)),per_page:String(Math.min(Math.max(input.perPage??30,1),100))}};
}
export function buildGetPullRequestRequest(repo:string,number:number):GitHubRequest{
  return {method:"GET",path:`repos/${ownerRepo.parse(repo)}/pulls/${z.number().int().positive().parse(number)}`};
}
const createIssue=z.object({title:z.string().trim().min(1).max(256),body:z.string().max(16384).optional(),
  labels:z.array(z.string().min(1).max(64)).max(16).optional()}).strict();
export function buildCreateIssueRequest(repo:string,raw:unknown):GitHubRequest{
  const data=createIssue.parse(raw);
  return {method:"POST",path:`repos/${ownerRepo.parse(repo)}/issues`,body:data};
}

const repoSchema=z.object({full_name:z.string().max(256),private:z.boolean(),default_branch:z.string().max(256),
  updated_at:z.string(),html_url:z.string().max(512)}).passthrough();
export type GitHubRepoSummary={fullName:string;private:boolean;defaultBranch:string;updatedAt:string|null;url:string};
export function projectRepo(body:unknown):GitHubRepoSummary{
  const r=repoSchema.parse(body);
  return {fullName:r.full_name,private:r.private,defaultBranch:r.default_branch,updatedAt:canonical(r.updated_at),url:r.html_url};
}
const issueSchema=z.object({number:z.number().int(),title:bounded(512),state:z.string().max(32),
  labels:z.array(z.object({name:z.string().max(64)}).passthrough()).max(32).optional(),
  created_at:z.string(),pull_request:z.unknown().optional()}).passthrough();
export type GitHubIssueSummary={number:number;title:string;state:string;labels:string[];createdAt:string|null;isPullRequest:boolean};
export function projectIssue(body:unknown):GitHubIssueSummary{
  const i=issueSchema.parse(body);
  return {number:i.number,title:i.title,state:i.state,labels:(i.labels??[]).map(l=>l.name),
    createdAt:canonical(i.created_at),isPullRequest:i.pull_request!==undefined};
}
const pullSchema=z.object({number:z.number().int(),title:bounded(512),state:z.string().max(32),merged:z.boolean().optional(),
  head:z.object({ref:z.string().max(256)}).passthrough(),base:z.object({ref:z.string().max(256)}).passthrough(),
  created_at:z.string()}).passthrough();
export type GitHubPullSummary={number:number;title:string;state:string;merged:boolean;headRef:string;baseRef:string;createdAt:string|null};
export function projectPull(body:unknown):GitHubPullSummary{
  const p=pullSchema.parse(body);
  return {number:p.number,title:p.title,state:p.state,merged:p.merged??false,
    headRef:p.head.ref,baseRef:p.base.ref,createdAt:canonical(p.created_at)};
}

// --- Delimited write: issue creation behind an allowlist (AION-004) --------
// GitHub writes are delimited twice: the only write operation is issue
// creation (no pushes, no merges, no comments), and it only reaches the
// transport when the target repository is on the operator allowlist
// (AION_GITHUB_WRITE_ALLOWLIST, comma-separated "owner/repo" entries).
// Repository names compare case-insensitively, as GitHub treats them.
// A denied repo is refused before any network call, and the receipt carries
// the provider issue number plus a SHA-256 of the exact provider response.
export function parseGitHubWriteAllowlist(value:string|undefined):string[]{
  if(!value)return [];
  const entries=value.split(",").map(s=>s.trim()).filter(Boolean);
  return [...new Set(entries.map(e=>ownerRepo.parse(e).toLowerCase()))];
}
export function githubWriteAllowlistFromEnv(env:Record<string,string|undefined>=process.env):string[]{
  return parseGitHubWriteAllowlist(env.AION_GITHUB_WRITE_ALLOWLIST);
}
export function githubWriteAllowed(allowlist:readonly string[],repo:string):boolean{
  return allowlist.includes(ownerRepo.parse(repo).toLowerCase());
}
export type GitHubIssueReceipt=GitHubIssueSummary&{responseHash:string};
export async function createGitHubIssue(transport:GitHubTransport,repo:string,raw:unknown,
    allowlist:readonly string[]):Promise<GitHubIssueReceipt>{
  if(!githubWriteAllowed(allowlist,repo))throw new GitHubIntegrationError("PERMISSION_DENIED");
  const request=buildCreateIssueRequest(repo,raw);
  const response=await transport.request(request);
  if(response.status<200||response.status>=300){
    if(response.status===401||response.status===403)throw new GitHubIntegrationError("PERMISSION_DENIED");
    if(response.status===404)throw new GitHubIntegrationError("NOT_FOUND");
    if(response.status===429)throw new GitHubIntegrationError("RATE_LIMIT");
    if(response.status>=500)throw new GitHubIntegrationError("UNAVAILABLE");
    throw new GitHubIntegrationError("INVALID_RESPONSE");
  }
  let summary:GitHubIssueSummary;
  try{summary=projectIssue(response.body);}
  catch{throw new GitHubIntegrationError("INVALID_RESPONSE");}
  return {...summary!,responseHash:createHash("sha256").update(JSON.stringify(response.body),"utf8").digest("hex")};
}

export async function listGitHubRepos(transport:GitHubTransport,input:{page?:number;perPage?:number}={}){
  return callGitHub(transport,buildListReposRequest(input),
    body=>z.array(repoSchema).max(100).parse(body).map(r=>projectRepo(r)));
}
export async function listGitHubIssues(transport:GitHubTransport,repo:string,input:{state?:"open"|"closed"|"all";page?:number;perPage?:number}={}){
  return callGitHub(transport,buildListIssuesRequest(repo,input),
    body=>z.array(issueSchema).max(100).parse(body).map(i=>projectIssue(i)));
}
export async function getGitHubPull(transport:GitHubTransport,repo:string,number:number){
  return callGitHub(transport,buildGetPullRequestRequest(repo,number),projectPull);
}
