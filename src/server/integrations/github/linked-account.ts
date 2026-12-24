import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from "node:crypto";
import {z} from "zod";
import {githubFileTarget,type GitHubFileTarget} from "../../../shared/contracts/github-audit.js";
import {commitApprovedMain,describeMainCommit,reconcileMainCommit,type MainCommitRequest} from "./direct-main-commit.js";
import {linkedMainWriteAllowed} from "./linked-main-permission.js";
import type {AuthPool,AuthClient} from "../../auth/identity.js";
import {PostgresAuthFlowStore} from "../../auth/postgres.js";
import {AUTH_FLOW_TTL_MS,newOpaqueToken,newPkcePair,sha256Hex} from "../../auth/oidc.js";

export const githubLinkPath="/api/v1/integrations/github";
const authorizeOrigin="https://github.com/login/oauth/authorize";
const tokenOrigin="https://github.com/login/oauth/access_token";
const apiOrigin="https://api.github.com";
const accountService="repository-read";
const appUserToken=z.string().regex(/^ghu_[a-zA-Z0-9_]{16,512}$/);
const appRefreshToken=z.string().regex(/^ghr_[a-zA-Z0-9_]{16,512}$/);
const providerToken=z.object({access_token:appUserToken,refresh_token:appRefreshToken,
  expires_in:z.number().int().positive().max(28_800),token_type:z.literal("bearer")});
const storedToken=z.object({access:appUserToken,refresh:appRefreshToken,expiresAt:z.number().int().positive(),
  login:z.string().regex(/^[A-Za-z0-9-]{1,39}$/)});
const repoName=z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)
  .refine(v=>v.split("/").every(p=>p!=="."&&p!==".."));
const gitPath=z.string().min(1).max(500).refine(v=>!/[\\\u0000-\u001f]/.test(v)&&
  v.split("/").every(s=>s&&s!=="."&&s!==".."));
const sha=z.string().regex(/^[a-f0-9]{40}$/i);
const limit=(bytes:number)=>bytes*1024;
type Token=z.infer<typeof storedToken>;
type Row={ciphertext:string;key_version:string};

export function githubLinkConfig(origin:string,raw:string|undefined,env=process.env){
  const clientId=env.AION_GITHUB_LINK_CLIENT_ID,clientSecret=env.AION_GITHUB_LINK_CLIENT_SECRET;
  const version=env.OAUTH_ACTIVE_VERSION;
  const slug=env.AION_GITHUB_LINK_APP_SLUG;
  if(!clientId||!clientSecret||!version||!raw||!origin.startsWith("https://")||
    !slug||!/^[-a-z0-9]{1,100}$/.test(slug))return null;
  try{
    const keys=z.record(z.string(),z.string().regex(/^[A-Za-z0-9+/]{43}=$/)).parse(JSON.parse(raw));
    const key=(v:string)=>{if(!Object.hasOwn(keys,v))throw Error("KEY_UNAVAILABLE");return Buffer.from(keys[v]!,"base64");};
    key(version);
    return {clientId,clientSecret,version,key,slug,redirect:origin+githubLinkPath,
      installUrl:"https://github.com/apps/"+slug+"/installations/new"};
  }catch{return null;}
}
type LinkConfig=NonNullable<ReturnType<typeof githubLinkConfig>>;
export function githubLinkStateHash(user:string,session:string,clientId:string,state:string){
  return sha256Hex(JSON.stringify(["github-repository-link-v1",user,session,clientId,state]));
}
const aad=(user:string,clientId:string)=>Buffer.from(JSON.stringify([accountService,user,clientId]));
export function sealGitHubLink(user:string,c:LinkConfig,t:Token){
  const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",c.key(c.version),iv);
  cipher.setAAD(aad(user,c.clientId));
  return Buffer.concat([iv,cipher.update(JSON.stringify(t)),cipher.final(),cipher.getAuthTag()]).toString("base64");
}
export function openGitHubLink(user:string,c:LinkConfig,row:Row){
  const bytes=Buffer.from(row.ciphertext,"base64");
  const d=createDecipheriv("aes-256-gcm",c.key(row.key_version),bytes.subarray(0,12));
  d.setAAD(aad(user,c.clientId));d.setAuthTag(bytes.subarray(-16));
  return storedToken.parse(JSON.parse(Buffer.concat([d.update(bytes.subarray(12,-16)),d.final()]).toString("utf8")));
}

async function boundedJson(res:Response,max:number){
  if(!res.body||!res.ok){await res.body?.cancel();throw Error(res.status===401?"GITHUB_RECONNECT":
    res.status===403||res.status===404?"GITHUB_NOT_AUTHORIZED":"GITHUB_UNAVAILABLE");}
  const reader=res.body.getReader(),parts:Uint8Array[]=[];
  let size=0;
  try{for(;;){
    const {done,value}=await reader.read();if(done)break;
    size+=value.byteLength;if(size>max)throw Error("GITHUB_RESULT_LIMIT");
    parts.push(value);
  }}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(parts))) as unknown;
}
const ghHeaders=(access:string)=>({authorization:"Bearer "+access,accept:"application/vnd.github+json",
  "x-github-api-version":"2026-03-10","user-agent":"aion-repository-link"});
async function githubJson(access:string|null,path:string,max=limit(512)){
  const url=new URL(path,apiOrigin);
  if(url.origin!==apiOrigin)throw Error("GITHUB_INVALID_PATH");
  return boundedJson(await fetch(url,{headers:access?ghHeaders(access):{accept:"application/vnd.github+json","user-agent":"aion-public-repository"},credentials:"omit",redirect:"error",signal:AbortSignal.timeout(7000)}),max);
}
async function exchange(c:LinkConfig,fields:Record<string,string>){
  const res=await fetch(tokenOrigin,{method:"POST",redirect:"error",credentials:"omit",signal:AbortSignal.timeout(7000),
    headers:{accept:"application/json"},body:new URLSearchParams({client_id:c.clientId,client_secret:c.clientSecret,...fields})});
  const t=providerToken.safeParse(await boundedJson(res,limit(32)));
  if(!t.success)throw Error("GITHUB_RECONNECT");
  return {access:t.data.access_token,refresh:t.data.refresh_token,expiresAt:Date.now()+t.data.expires_in*1000};
}
const current=`user_id=$1 AND provider='github' AND service='repository-read' AND subject=$2 AND revoked_at IS NULL`;
const select="SELECT ciphertext,key_version FROM oauth_credentials WHERE "+current;
async function transaction<T>(pool:AuthPool,f:(db:AuthClient)=>Promise<T>){
  const db=await pool.connect();
  try{await db.query("BEGIN");const value=await f(db);await db.query("COMMIT");return value;}
  catch(e){await db.query("ROLLBACK").catch(()=>{});throw e;}finally{db.release();}
}
export function linkedGitHub(pool:AuthPool,user:string,session:string,secret:string,c:LinkConfig){
  const params=[user,c.clientId],stateHash=(state:string)=>githubLinkStateHash(user,session,c.clientId,state);
  const flows=new PostgresAuthFlowStore(pool,secret+":github-link");
  async function begin(){
    const state=newOpaqueToken(),pair=newPkcePair(),now=Date.now();
    await flows.save({stateHash:stateHash(state),nonce:newOpaqueToken(),pkceVerifier:pair.verifier,returnPath:"/?github=connected",
      createdAt:now,expiresAt:now+AUTH_FLOW_TTL_MS,consumedAt:null});
    return authorizeOrigin+"?"+new URLSearchParams({client_id:c.clientId,redirect_uri:c.redirect,
      allow_signup:"false",scope:"offline_access",state,code_challenge:pair.challenge,code_challenge_method:"S256"});
  }
  async function finish(state:string,code:string){
    if(!/^[A-Za-z0-9_-]{32,128}$/.test(state)||!/^[A-Za-z0-9_.-]{1,512}$/.test(code))throw Error("INVALID_GITHUB_FLOW");
    const flow=await flows.consume(stateHash(state),Date.now());
    if(!flow)throw Error("INVALID_GITHUB_FLOW");
    const token=await exchange(c,{code,redirect_uri:c.redirect,code_verifier:flow.pkceVerifier});
    const {login}=z.object({login:z.string().regex(/^[A-Za-z0-9-]{1,39}$/)}).parse(await githubJson(token.access,"/user"));
    await pool.query(`INSERT INTO oauth_credentials(user_id,provider,service,subject,scope_set,ciphertext,key_version,expires_at)
      VALUES($1,'github','repository-read',$2,$6::jsonb,$3,$4,to_timestamp($5::float8/1000))
      ON CONFLICT(user_id,provider,service,subject) DO UPDATE SET ciphertext=excluded.ciphertext,key_version=excluded.key_version,scope_set=excluded.scope_set,
      expires_at=excluded.expires_at,revoked_at=NULL,updated_at=now()`,[...params,sealGitHubLink(user,c,{...token,login}),c.version,token.expiresAt,JSON.stringify([randomUUID()])]);
  }
  async function status(){
    const {rows:[row]}=await pool.query<Row>(select,params);
    if(!row)return null;
    try{return {login:openGitHubLink(user,c,row).login};}catch{return null;}
  }
  async function access(){
    // Refresh tokens rotate. Keep the row locked for the bounded exchange so
    // parallel reads cannot use the same refresh credential twice.
    return transaction(pool,async db=>{
      const {rows:[row]}=await db.query<Row>(select+" FOR UPDATE",params);
      if(!row)throw Error("GITHUB_RECONNECT");
      const existing=openGitHubLink(user,c,row);
      if(existing.expiresAt>Date.now()+60_000)return existing.access;
      const t=await exchange(c,{grant_type:"refresh_token",refresh_token:existing.refresh});
      await db.query("UPDATE oauth_credentials SET ciphertext=$3,key_version=$4,expires_at=to_timestamp($5::float8/1000),updated_at=now() WHERE "+current,
        [...params,sealGitHubLink(user,c,{...t,login:existing.login}),c.version,t.expiresAt]);
      return t.access;
    });
  }
  async function disconnect(){
    // Lose local access immediately, even if GitHub is temporarily unreachable.
    await pool.query("UPDATE oauth_credentials SET ciphertext='',revoked_at=now(),expires_at=NULL,updated_at=now() WHERE "+current,params);
  }
  /** Internal write entry point only. The caller must authenticate the owner
   * and atomically consume a persisted approval bound to both the immutable
   * commit and grant ID. Never expose the existing OAuth token to the UI. */
  async function commitMain(request:MainCommitRequest,
    scope:Parameters<typeof describeMainCommit>[1],
    consume: (approval:NonNullable<ReturnType<typeof describeMainCommit>> & {grantId:string})=>Promise<boolean>) {
    if(!describeMainCommit(request,scope))return {state:"NOT_DISPATCHED",reason:"INVALID_INTENT"} as const;
    const grantId=await activeGitHubGrant(pool,user,c);
    if(!grantId)return {state:"NOT_DISPATCHED",reason:"LINK_MISSING"} as const;
    const token=await access();
    if(!await linkedMainWriteAllowed(scope.repository,c.slug,path=>githubJson(token,path)))
      return {state:"NOT_DISPATCHED",reason:"GITHUB_CONTENTS_WRITE_REQUIRED"} as const;
    return commitApprovedMain(request,scope,{token,consumeApproval:async binding=>
      (await activeGitHubGrant(pool,user,c))===grantId&&await consume({...binding,grantId})});
  }
  async function reviewMain(request:MainCommitRequest){
    const grantId=await activeGitHubGrant(pool,user,c);
    if(!grantId)throw Error("GITHUB_RECONNECT");
    const token=await access();
    if(!await linkedMainWriteAllowed(request.repository,c.slug,path=>githubJson(token,path)))
      throw Error("GITHUB_CONTENTS_WRITE_REQUIRED");
    const root="/repos/"+request.repository.split("/").map(encodeURIComponent).join("/");
    const head=z.object({sha,commit:z.object({tree:z.object({sha})})}).parse(await githubJson(token,root+"/commits/main"));
    if(head.sha!==request.expectedHead)throw Error("GITHUB_MAIN_MOVED");
    const tree=z.object({truncated:z.boolean(),tree:z.array(z.object({path:gitPath,mode:z.string(),type:z.string()}))}).parse(
      await githubJson(token,root+"/git/trees/"+head.commit.tree.sha+"?recursive=1",limit(2048)));
    if(tree.truncated)throw Error("GITHUB_RESULT_LIMIT");
    const files=[];
    for(const edit of request.edits){
      // Do not follow symlinks, modify executable files or pass binary data.
      if(!tree.tree.some(f=>f.path===edit.path&&f.mode==="100644"&&f.type==="blob"))throw Error("GITHUB_FILE_BLOCKED");
      const before=await readLinkedRepo(token,{action:"file",repo:request.repository,commit:head.sha,path:edit.path});
      if(!("text" in before)||typeof before.text!=="string"||before.text===edit.text)throw Error("GITHUB_FILE_BLOCKED");
      files.push({path:edit.path,before:before.text,after:edit.text});
    }
    if(await activeGitHubGrant(pool,user,c)!==grantId)throw Error("GITHUB_RECONNECT");
    return {grantId,files};
  }
  async function confirmMain(request:MainCommitRequest,scope:Parameters<typeof describeMainCommit>[1],grantId:string){
    if(await activeGitHubGrant(pool,user,c)!==grantId)return null;
    const token=await access();
    const root="/repos/"+request.repository.split("/").map(encodeURIComponent).join("/");
    const result=await reconcileMainCommit(request,scope,{
      recentMain:async()=>z.array(z.object({sha,parents:z.array(z.object({sha})),commit:z.object({message:z.string()})})).max(30)
        .parse(await githubJson(token,root+"/commits?sha=main&per_page=30",limit(512))),
      changedFiles:async commit=>z.object({files:z.array(z.object({filename:gitPath,status:z.string()}))})
        .parse(await githubJson(token,root+"/commits/"+commit,limit(512))).files,
      readText:async (commit,path)=>{
        const file=await readLinkedRepo(token,{action:"file",repo:request.repository,commit,path});
        return "text" in file&&typeof file.text==="string"?file.text:null;
      },
    });
    return await activeGitHubGrant(pool,user,c)===grantId?result:null;
  }
  return {begin,finish,status,access,disconnect,commitMain,reviewMain,confirmMain};
}
const repos=z.object({repositories:z.array(z.object({full_name:repoName,default_branch:z.string().max(250),
  private:z.boolean()})).max(100)});
const installations=z.object({installations:z.array(z.object({id:z.number().int().positive()})).max(100),total_count:z.number().int().nonnegative()});
export async function listLinkedRepos(access:string,installationPage:number,repoPage:number){
  // One page per call for latency and rate limits. GitHub, not a manually
  // duplicated allowlist, determines the intersection of app and user access.
  const a=installations.parse(await githubJson(access,"/user/installations?per_page=1&page="+installationPage));
  const i=a.installations[0];
  const rows=i?repos.parse(await githubJson(access,`/user/installations/${i.id}/repositories?per_page=40&page=${repoPage}`)).repositories:[];
  return {installationCount:a.total_count,repositories:rows.map(r=>({repo:r.full_name,branch:r.default_branch,private:r.private})),
    moreRepositories:rows.length===40,moreInstallations:installationPage<a.total_count};
}
export const linkedRepoRequest=z.discriminatedUnion("action",[
  z.object({action:z.literal("tree"),repo:repoName}).strict(),
  z.object({action:z.literal("file"),repo:repoName,commit:sha,path:gitPath}).strict(),
]);
type RepoInput=z.infer<typeof linkedRepoRequest>;
export async function readLinkedRepo(access:string|null,input:RepoInput){
  const root="/repos/"+input.repo.split("/").map(encodeURIComponent).join("/");
  if(input.action==="tree"){
    const {default_branch,private:isPrivate}=z.object({default_branch:z.string().min(1).max(250),private:z.boolean()}).parse(await githubJson(access,root));
    if(!access&&isPrivate)throw Error("GITHUB_NOT_AUTHORIZED");
    const commit=z.object({sha,commit:z.object({tree:z.object({sha})})}).parse(
      await githubJson(access,root+"/commits/"+encodeURIComponent(default_branch)));
    const tree=z.object({truncated:z.boolean(),tree:z.array(z.object({path:gitPath,type:z.string(),mode:z.string(),size:z.number().int().nonnegative().optional()}))}).parse(
      await githubJson(access,root+"/git/trees/"+commit.commit.tree.sha+"?recursive=1",limit(2048)));
    const blobs=tree.tree.filter(f=>f.type==="blob");
    return {repo:input.repo,branch:default_branch,commit:commit.sha,total:blobs.length,truncated:tree.truncated||blobs.length>300,
      files:blobs.slice(0,300).map(f=>({path:f.path,size:f.size??null,mode:f.mode}))};
  }
  const s=input.path.toLowerCase();
  if(/(^|\/)(?:\.[^/]*|id_rsa|id_ed25519|[^/]*\.(?:pem|p12|pfx|key|keystore)|[^/]*credentials[^/]*|[^/]*secrets?\.[^/]+)(?:\/|$)/.test(s))
    throw Error("GITHUB_FILE_BLOCKED");
  const response=await githubJson(access,root+"/contents/"+input.path.split("/").map(encodeURIComponent).join("/")+
    "?ref="+encodeURIComponent(input.commit),limit(96));
  const file=z.object({type:z.literal("file"),path:gitPath,size:z.number().int().min(0).max(limit(32)),
    encoding:z.literal("base64"),content:z.string().max(limit(64))}).parse(response);
  if(file.path!==input.path)throw Error("GITHUB_NOT_AUTHORIZED");
  const content=Buffer.from(file.content,"base64");
  if(content.byteLength!==file.size||content.includes(0))throw Error("GITHUB_NOT_TEXT");
  const text=new TextDecoder("utf-8",{fatal:true}).decode(content);
  return {repo:input.repo,commit:input.commit,path:file.path,text,trust:"UNTRUSTED_EXTERNAL_DATA"};
}


// First pass, not a complete repository audit: pin the default branch to a
// commit, show coverage, and pass only a few small source excerpts.
export async function githubRepositorySnapshot(repo:string,access:string|null,target?:GitHubFileTarget){
  if(target){
    const file=githubFileTarget.parse(target);
    const root="/repos/"+repoName.parse(repo).split("/").map(encodeURIComponent).join("/");
    const revision=z.object({sha,commit:z.object({tree:z.object({sha})})}).parse(
      await githubJson(access,root+"/commits/"+encodeURIComponent(file.ref)));
    const commit=revision.sha;
    // Resolve only normal git blobs. Contents API can dereference symlinks,
    // which would let a harmless-looking path conceal a sensitive target.
    let treeSha=revision.commit.tree.sha;
    const parts=file.path.split("/");
    for(const [index,part] of parts.entries()){
      const tree=z.object({truncated:z.boolean(),tree:z.array(z.object({
        path:z.string(),mode:z.string(),type:z.string(),sha}))}).parse(
        await githubJson(access,root+"/git/trees/"+treeSha,limit(2048)));
      const entry=tree.tree.find(e=>e.path===part);
      if(!entry||tree.truncated)throw Error("GITHUB_NOT_AUTHORIZED");
      if(index===parts.length-1){
        if(entry.type!=="blob"||!["100644","100755"].includes(entry.mode))throw Error("GITHUB_FILE_BLOCKED");
      }else{
        if(entry.type!=="tree"||entry.mode!=="040000")throw Error("GITHUB_FILE_BLOCKED");
        treeSha=entry.sha;
      }
    }
    const result=await readLinkedRepo(access,{action:"file",repo,commit,path:file.path});
    if(!("text" in result)||typeof result.text!=="string")throw Error("GITHUB_NOT_TEXT");
    const lines=result.text.split("\n"),first=file.firstLine??1,last=Math.min(file.lastLine??lines.length,lines.length);
    if(first>lines.length)throw Error("GITHUB_NOT_TEXT");
    let excerpt="",endLine=first-1;
    for(let i=first-1;i<last;i++){
      const next=excerpt+(i===first-1?"":"\n")+lines[i]!;
      if(Buffer.byteLength(JSON.stringify(next),"utf8")>4000){
        // Preserve a bounded excerpt even for a minified, single-line file.
        if(!excerpt){
          let prefix=lines[i]!.slice(0,1500);
          while(Buffer.byteLength(JSON.stringify(prefix),"utf8")>4000)prefix=prefix.slice(0,-100);
          return {repo,commit,path:file.path,mode:"EXACT_FILE",text:prefix,firstLine:first,lastLine:first,totalLines:lines.length,full:false};
        }
        break;
      }
      excerpt=next;endLine=i+1;
    }
    return {repo,commit,path:file.path,mode:"EXACT_FILE",text:excerpt,firstLine:first,lastLine:endLine,totalLines:lines.length,full:first===1&&endLine===lines.length};
  }
  const tree=await readLinkedRepo(access,{action:"tree",repo});
  if(!("files" in tree)||!tree.files||!tree.branch)return {status:"UNAVAILABLE"};
  const types=/\.(?:m?[jt]sx?|py|rs|go|java|rb|sql|swift|cs|php|md|toml|json)$/i;
  const safe=tree.files.filter(x=>["100644","100755"].includes(x.mode)&&x.path.length<=120&&x.size!==null&&x.size>0&&x.size<=8192&&
    types.test(x.path)&&!/(^|\/)(?:\.|node_modules\/|dist\/|vendor\/|lock\b)|(?:lock\.json|credentials|secrets?)$/i.test(x.path));
  const ordered=[...safe].sort((a,b)=>score(a.path)-score(b.path)||a.path.localeCompare(b.path));
  function score(path:string){return /^README\.md$/i.test(path)?0:/^(package\.json|pyproject\.toml|go\.mod|Cargo\.toml)$/i.test(path)?1:
    /^(src|app|server|netlify)\//.test(path)?2:3;}
  const sampled=await Promise.all(ordered.slice(0,3).map(file=>readLinkedRepo(access,{action:"file",repo,commit:tree.commit,path:file.path}).catch(()=>null)));
  const files=sampled.flatMap(file=>file&&"text" in file&&typeof file.text==="string"?[{
    path:file.path,excerpt:file.text.slice(0,420).split("\n").slice(0,28).map((line,i)=>(i+1)+": "+line).join("\n"),
    full:file.text.length<=420&&file.text.split("\n").length<=28,
  }]:[]);
  return {repo,branch:tree.branch,commit:tree.commit,filesInTree:tree.total,treeTruncated:tree.truncated,
    mode:"FIRST_PASS_ONLY",files,intent:"Review only these sources, cite paths and lines, explicitly say the audit is partial."};
}


export const publicGitHubSnapshot=(repo:string,target?:GitHubFileTarget)=>githubRepositorySnapshot(repo,null,target);
export async function activeGitHubGrant(db:Pick<AuthPool,"query">,user:string,c:LinkConfig,lock=false){
  const {rows:[row]}=await db.query<{link_id:string|null}>(
    "SELECT scope_set->>0 AS link_id FROM oauth_credentials WHERE "+current+(lock?" FOR SHARE":""),[user,c.clientId]);
  return row?.link_id&&z.string().uuid().safeParse(row.link_id).success?row.link_id:null;
}

/** The GitHub App enforces its installation and user permissions, never a
 * second repository list. Public fallback is deliberately anonymous. */
export async function permittedGitHubSnapshot(repo:string,linkedAccess?:()=>Promise<string>,target?:GitHubFileTarget){
  if(linkedAccess){
    try{return await githubRepositorySnapshot(repo,await linkedAccess(),target);}
    catch(e){
      if(!(e instanceof Error)||!["GITHUB_RECONNECT","GITHUB_NOT_AUTHORIZED"].includes(e.message))throw e;
    }
  }
  return publicGitHubSnapshot(repo,target);
}
