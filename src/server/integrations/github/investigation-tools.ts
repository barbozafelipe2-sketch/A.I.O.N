import {createHash} from "node:crypto";
import {z} from "zod";

/** Read-only repository investigation. Model arguments never select a repo,
 * revision, URL, credential, or alternate grant. The caller supplies the
 * already persisted immutable pin and rechecks the current scoped consent. */
const repoName=z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)
  .refine(v=>v.split("/").every(p=>p!=="."&&p!==".."));
const sha=z.string().regex(/^[a-f0-9]{40}$/);
const path=z.string().min(1).max(500).refine(v=>!/[\\\u0000-\u001f]/.test(v)&&v.split("/").every(s=>s&&s!=="."&&s!==".."));
const line=z.number().int().min(1).max(200000);
const offset=z.number().int().nonnegative().max(100000).optional();
const size=z.number().int().min(1).max(100).optional();
const query=z.string().trim().min(2).max(120).refine(s=>!/[\r\n\u0000]/.test(s));
const searchFields={query,offset,prefix:path.optional()};
const fileFields={path,firstLine:line.optional(),lastLine:line.optional()};
export const githubInvestigationArgs=z.discriminatedUnion("action",[
  z.object({action:z.literal("info")}).strict(),
  z.object({action:z.literal("tree"),offset,limit:size}).strict(),
  z.object({action:z.literal("file"),...fileFields}).strict().refine(v=>v.lastLine===undefined||v.lastLine>=(v.firstLine??1)),
  z.object({action:z.literal("files"),paths:z.array(path).min(1).max(4)}).strict(),
  z.object({action:z.literal("grep"),...searchFields}).strict(),
  z.object({action:z.literal("search"),...searchFields}).strict(),
]);
export type GitHubInvestigationArgs=z.infer<typeof githubInvestigationArgs>;
export type GitHubInvestigationScope={repo:string;commit:string};
export type GitHubInvestigationAuth={
  access:()=>Promise<string|null>;
  ensureAuthorized:()=>Promise<boolean>;
};
const origin="https://api.github.com",treeCap=2*1024*1024,fileCap=512*1024;
const safeSource=/\.(?:m?[jt]sx?|py|rs|go|java|rb|sql|swift|cs|php|md|toml|json|ya?ml|html|css|scss|sh|c|cpp|h)$/i;
const blocked=/(^|\/)(?:\.[^/]*|id_rsa|id_ed25519|[^/]*\.(?:pem|p12|pfx|key|keystore)|[^/]*credentials[^/]*|[^/]*secrets?\.[^/]+)(?:\/|$)/i;
const generated=/(^|\/)(?:node_modules|dist|vendor|coverage|build)(?:\/|$)|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i;
const revision=z.object({sha,commit:z.object({tree:z.object({sha})})});
const treeEntry=z.object({path,mode:z.string(),type:z.string(),sha,size:z.number().int().nonnegative().optional()});
const gitTree=z.object({truncated:z.boolean(),tree:z.array(treeEntry)});
type Entry=z.infer<typeof treeEntry>;
const readable=(e:Entry)=>e.type==="blob"&&["100644","100755"].includes(e.mode)&&!blocked.test(e.path)&&!generated.test(e.path);
const fail=()=>{throw Error("GITHUB_NOT_AUTHORIZED");};
async function boundedJson(response:Response,cap:number){
  if(!response.ok||!response.body){
    await response.body?.cancel();
    throw Error(response.status===401?"GITHUB_RECONNECT":response.status===403||response.status===404?"GITHUB_NOT_AUTHORIZED":"GITHUB_UNAVAILABLE");
  }
  const reader=response.body.getReader(),parts:Uint8Array[]=[];let bytes=0;
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;
      bytes+=value.byteLength;if(bytes>cap)throw Error("GITHUB_RESULT_LIMIT");parts.push(value);}
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(parts))) as unknown;
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
function boundedLine(s:string,bytes=800){
  let v=s.slice(0,bytes);
  while(Buffer.byteLength(JSON.stringify(v),"utf8")>bytes)v=v.slice(0,Math.floor(v.length*0.9));
  return v;
}
function evidence(text:string,firstLine=1,lastLine:number|undefined=undefined,cap=4800){
  const lines=text.split("\n"),last=Math.min(lastLine??lines.length,lines.length);
  const found:{line:number;text:string;truncated:boolean}[]=[];
  let size=0;
  for(let i=firstLine;i<=last;i++){
    const raw=lines[i-1]!, value=boundedLine(raw,1800),item={line:i,text:value,truncated:value!==raw};
    const next=Buffer.byteLength(JSON.stringify(item));
    if(size+next>cap||found.length>=180)break;
    size+=next;found.push(item);
  }
  const endLine=found.at(-1)?.line??firstLine-1;
  return {firstLine,lastLine:endLine,totalLines:lines.length,lines:found,
    full:firstLine===1&&endLine===lines.length&&found.every(l=>!l.truncated),more:endLine<last};
}
const notReadable=new Set(["GITHUB_FILE_BLOCKED","GITHUB_NOT_TEXT","GITHUB_FILE_LIMIT"]);
function reason(err:unknown){return err instanceof Error&&notReadable.has(err.message)?err.message:null;}

export async function investigateGitHub(scope:GitHubInvestigationScope,raw:unknown,auth:GitHubInvestigationAuth){
  const repo=repoName.parse(scope.repo),commit=sha.parse(scope.commit),args=githubInvestigationArgs.parse(raw);
  const root="/repos/"+repo.split("/").map(encodeURIComponent).join("/");
  const valid=async()=>{if(!await auth.ensureAuthorized())fail();};
  await valid();
  const token=await auth.access();
  await valid();
  async function request(urlPath:string,cap=512*1024){
    await valid();
    const url=new URL(urlPath,origin);
    if(url.origin!==origin||!url.pathname.startsWith(root+"/")&&url.pathname!==root)fail();
    const result=await boundedJson(await fetch(url,{
      headers:{accept:"application/vnd.github+json","x-github-api-version":"2026-03-10","user-agent":"aion-repository-investigation",
        ...(token?{authorization:"Bearer "+token}:{})},credentials:"omit",redirect:"error",signal:AbortSignal.timeout(7000),
    }),cap);
    await valid();return result;
  }
  const pin=revision.parse(await request(root+"/commits/"+commit));
  if(pin.sha!==commit)fail();
  const tree=gitTree.parse(await request(root+"/git/trees/"+pin.commit.tree.sha+"?recursive=1",treeCap));
  const files=tree.tree.filter(readable).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  const byPath=new Map(files.map(e=>[e.path,e]));
  const binding={status:"OK" as const,repo,commit,trust:"UNTRUSTED_EXTERNAL_DATA" as const,treeTruncated:tree.truncated};
  async function getFile(name:string){
    const entry=byPath.get(name);
    if(!entry)throw Error("GITHUB_FILE_BLOCKED");
    if(entry.size===undefined||entry.size>fileCap)throw Error("GITHUB_FILE_LIMIT");
    const blob=z.object({sha,size:z.number().int().nonnegative().max(fileCap),encoding:z.literal("base64"),
      content:z.string().max(800000)}).parse(await request(root+"/git/blobs/"+entry.sha,1024*1024));
    const bytes=Buffer.from(blob.content,"base64");
    if(blob.sha!==entry.sha||blob.size!==entry.size||bytes.byteLength!==blob.size||
        createHash("sha1").update("blob "+bytes.byteLength+"\0").update(bytes).digest("hex")!==entry.sha)fail();
    if(bytes.includes(0))throw Error("GITHUB_NOT_TEXT");
    try{return new TextDecoder("utf-8",{fatal:true}).decode(bytes);}
    catch{throw Error("GITHUB_NOT_TEXT");}
  }
  async function readOne(name:string,first=1,last?:number,cap=4800){
    try{return {status:"READ",path:name,...evidence(await getFile(name),first,last,cap)} as const;}
    catch(err){const why=reason(err);if(!why)throw err;return {status:"SKIPPED",path:name,reason:why} as const;}
  }
  if(args.action==="info"){
    const metadata=z.object({full_name:repoName,default_branch:z.string().max(250),private:z.boolean()}).parse(await request(root));
    if(metadata.full_name.toLowerCase()!==repo.toLowerCase()||!token&&metadata.private)fail();
    return {...binding,action:args.action,metadata:{...metadata},visibleFiles:files.length,excludedEntries:tree.tree.length-files.length,
      coverage:"Tree metadata only; no content reviewed."};
  }
  if(args.action==="tree"){
    const start=args.offset??0,limit=args.limit??50,page:Entry[]=[];
    let bytes=0;
    for(const entry of files.slice(start,start+limit)){
      const next=Buffer.byteLength(JSON.stringify({path:entry.path,size:entry.size??null}));
      if(bytes+next>4500)break;bytes+=next;page.push(entry);
    }
    return {...binding,action:args.action,offset:start,nextOffset:start+page.length<files.length?start+page.length:null,
      total:files.length,files:page.map(e=>({path:e.path,size:e.size??null})),coverage:"Tree metadata only; no content reviewed."};
  }
  if(args.action==="file")return {...binding,action:args.action,file:await readOne(args.path,args.firstLine,args.lastLine)};
  if(args.action==="files"){
    const results=await Promise.all([...new Set(args.paths)].map(name=>readOne(name,1,undefined,600)));
    return {...binding,action:args.action,files:results};
  }
  const eligible=files.filter(e=>(args.action==="grep"||safeSource.test(e.path))&&
    (!args.prefix||e.path===args.prefix||e.path.startsWith(args.prefix+"/")));
  const start=args.offset??0,page:Entry[]=[],needle=args.query.toLowerCase();
  let pathBytes=0;
  for(const entry of eligible.slice(start,start+16)){
    const next=Buffer.byteLength(JSON.stringify(entry.path));if(pathBytes+next>2200)break;pathBytes+=next;page.push(entry);
  }
  const matches:{path:string;line:number;text:string;truncated:boolean}[]=[];
  const reviewed:string[]=[],skipped:{path:string;reason:string}[]=[];
  let size=0,matchLimitReached=false;
  for(let offset=0;offset<page.length;offset+=4){
    const group=await Promise.all(page.slice(offset,offset+4).map(async entry=>{
      try{return {entry,content:await getFile(entry.path),skip:null};}
      catch(err){const why=reason(err);if(!why)throw err;return {entry,content:null,skip:why};}
    }));
    for(const {entry,content,skip} of group){
    if(content===null){skipped.push({path:entry.path,reason:skip!});continue;}
    const lines=content.split("\n");reviewed.push(entry.path);
    for(const [index,rawLine] of lines.entries()){
      if(!rawLine.toLowerCase().includes(needle))continue;
      const pos=rawLine.toLowerCase().indexOf(needle),startColumn=Math.max(0,pos-100),value=boundedLine(rawLine.slice(startColumn)),item={path:entry.path,line:index+1,text:value,truncated:value!==rawLine};
      const next=Buffer.byteLength(JSON.stringify(item));
      if(size+next>2100||matches.length>=50){matchLimitReached=true;continue;}
      size+=next;matches.push(item);
    }
    }
  }
  return {...binding,action:args.action,query:args.query,offset:start,total:eligible.length,
    nextOffset:start+page.length<eligible.length?start+page.length:null,reviewed,skipped,matches,matchLimitReached,
    coverage:"Literal, case-insensitive search within listed reviewed files only. Omitted and truncated matches are not evidence of absence."};
}
