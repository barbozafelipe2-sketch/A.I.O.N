import {z} from "zod";

export type InvestigationReceipt={kind:"github"|"web"|"skill"|"memory";value:unknown};
const pathSchema=z.string().min(1).max(500).refine(p=>!p.includes("\\")&&![...p].some(c=>c.charCodeAt(0)<32)&&p.split("/").every(x=>x&&x!=="."&&x!==".."));
const line=z.number().int().min(1).max(200000);
const rangeSchema=z.object({path:pathSchema,firstLine:line,lastLine:line}).strict().refine(r=>r.lastLine>=r.firstLine);
const finding=z.object({title:z.string().trim().min(1).max(240),severity:z.enum(["critical","high","medium","low","info"]),evidence:rangeSchema}).strict();
export const investigationMemoryArgs=z.object({
  goal:z.string().trim().min(1).max(360).optional(),
  findings:z.array(finding).max(8).optional(),
  nextSteps:z.array(z.string().trim().min(1).max(240)).max(5).optional(),
}).strict().refine(v=>v.goal!==undefined||v.findings!==undefined||v.nextSteps!==undefined);
type Note=z.infer<typeof investigationMemoryArgs>;
type Range=[number,number];
type FileCoverage={path:string;totalLines:number|null;observedRanges:Range[];fragmentLines:number[];complete:boolean;searchMatches:number[];searchQueries:string[]};
type RepoCoverage={repo:string;commit:string;visibleFiles:number|null;treeTruncated:boolean|null;excludedEntries:number|null;
  treePages:Range[];files:FileCoverage[];pathsListed:string[];searches:{query:string;total:number|null;reviewed:string[];skipped:string[];more:boolean;matchesTruncated:boolean}[];
  unavailable:{path:string;reason:string}[];completeContentFiles:number;observedContentFiles:number;unreviewedVisibleFiles:number|null;status:"PARTIAL_EVIDENCE_ONLY"};
const record=(v:unknown):Record<string,unknown>|null=>v!==null&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:null;
const array=(v:unknown):unknown[]=>Array.isArray(v)?v:[];
const num=(v:unknown):number|null=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0?v:null;
const str=(v:unknown,max=500):string|null=>typeof v==="string"&&v.length>0&&v.length<=max?v:null;
const path=(v:unknown)=>pathSchema.safeParse(v).success?v as string:null;
const unique=<T>(arr:T[])=>[...new Set(arr)];
function mergeRanges(ranges:Range[]):Range[]{
  const result:Range[]=[];
  for(const [first,last] of [...ranges].sort((a,b)=>a[0]-b[0]||a[1]-b[1])){
    const prev=result.at(-1);
    if(prev&&first<=prev[1]+1)prev[1]=Math.max(last,prev[1]);
    else result.push([first,last]);
  }
  return result;
}
const bounded=(a:unknown)=>Buffer.byteLength(JSON.stringify(a),"utf8");

/** Only tool response fields contribute to coverage. A model note records hypotheses
 * and planned actions, never proves a finding or expands an evidence range.
 * Callers must supply authenticated, same-task immutable receipts. */
export function buildInvestigationCoverage(receipts:readonly InvestigationReceipt[]){
  const repos=new Map<string,RepoCoverage>(),web=new Map<string,{url:string;status:string;coverage:string|null}>(),skillIds=new Set<string>();
  let repositoryFailures=0,webFailures=0;
  function fileFor(repo:RepoCoverage,p:string){
    let f=repo.files.find(f=>f.path===p);
    if(!f){f={path:p,totalLines:null,observedRanges:[],fragmentLines:[],complete:false,searchMatches:[],searchQueries:[]};repo.files.push(f);}
    return f;
  }
  function addFile(repo:RepoCoverage,value:unknown){
    const r=record(value),p=path(r?.path);if(!r||!p)return;
    if(r.status==="SKIPPED"){repo.unavailable.push({path:p,reason:str(r.reason,80)??"SKIPPED"});return;}
    if(r.status!=="READ")return;
    const f=fileFor(repo,p),total=num(r.totalLines);
    if(total!==null&&total>0&&total<=200000)f.totalLines=total;
    for(const item of array(r.lines)){
      const row=record(item),n=num(row?.line);
      if(!row||n===null||n<1||n>200000||(f.totalLines!==null&&n>f.totalLines)||typeof row.text!=="string")continue;
      if(row.truncated===false)f.observedRanges.push([n,n]);
      else if(row.truncated===true)f.fragmentLines.push(n);
    }
  }
  for(const receipt of receipts){
    const r=record(receipt.value);
    if(receipt.kind==="github"){
      const name=str(r?.repo,210),commit=str(r?.commit,40);
      if(!r||!name||!commit||!/^[a-f0-9]{40}$/.test(commit)||r.status==="UNAVAILABLE"){repositoryFailures++;continue;}
      const key=name.toLowerCase()+"@"+commit;
      let repo=repos.get(key);
      if(!repo){repo={repo:name,commit,visibleFiles:null,treeTruncated:null,excludedEntries:null,treePages:[],files:[],pathsListed:[],searches:[],unavailable:[],completeContentFiles:0,observedContentFiles:0,unreviewedVisibleFiles:null,status:"PARTIAL_EVIDENCE_ONLY"};repos.set(key,repo);}
      if(typeof r.treeTruncated==="boolean")repo.treeTruncated=repo.treeTruncated===true||r.treeTruncated;
      if(r.status!=="OK"){
        // Legacy pinned first-pass samples are not line proof. Retain their paths/count,
        // but only exact full files can be counted as observed lines.
        if(r.mode==="FIRST_PASS_ONLY"){
          for(const sample of array(r.files)){const a=record(sample),p=path(a?.path);if(p)repo.pathsListed.push(p);}
        }else if(r.mode==="EXACT_FILE"&&r.full===true&&typeof r.text==="string"){
          const p=path(r.path),total=num(r.totalLines),parts=r.text.split("\n");
          if(p&&total!==null&&total===parts.length&&r.firstLine===1&&r.lastLine===total){const f=fileFor(repo,p);f.totalLines=total;f.observedRanges.push([1,total]);}
        }else repositoryFailures++;
        continue;
      }
      if(r.action==="info"){
        repo.visibleFiles=num(r.visibleFiles)??repo.visibleFiles;
        repo.excludedEntries=num(r.excludedEntries)??repo.excludedEntries;
      }else if(r.action==="tree"){
        repo.visibleFiles=num(r.total)??repo.visibleFiles;
        const files=array(r.files),offset=num(r.offset);
        if(offset!==null&&files.length>0)repo.treePages.push([offset+1,offset+files.length]);
        for(const a of files){const p=path(record(a)?.path);if(p)repo.pathsListed.push(p);}
      }else if(r.action==="file"||r.action==="files"){
        for(const item of r.action==="file"?[r.file]:array(r.files))addFile(repo,item);
      }else if(r.action==="grep"||r.action==="search"){
        const q=str(r.query,120);if(!q)continue;
        const reviewed=array(r.reviewed).flatMap(v=>path(v)?[v as string]:[]);
        const skipped=array(r.skipped).flatMap(v=>{const a=record(v),p=path(a?.path);return p?[p]:[]});
        repo.searches.push({query:q,total:num(r.total),reviewed,skipped,more:r.nextOffset!==null,matchesTruncated:r.matchLimitReached===true});
        for(const p of reviewed)fileFor(repo,p).searchQueries.push(q);
        for(const raw of array(r.matches)){
          const a=record(raw),p=path(a?.path),n=num(a?.line);
          if(!a||!p||n===null||n<1||n>200000||!reviewed.includes(p)||typeof a.text!=="string")continue;
          const f=fileFor(repo,p);f.searchMatches.push(n);
          if(a.truncated===false)f.observedRanges.push([n,n]);else if(a.truncated===true)f.fragmentLines.push(n);
        }
      }
    }else if(receipt.kind==="web"){
      const u=str(r?.url,640),status=str(r?.status,80);
      if(!r||!u||!status){webFailures++;continue;}
      if(status==="ALREADY_READ")continue;
      const observed=status==="READ"&&typeof r.excerpt==="string"&&r.excerpt.length>0;
      if(!observed)webFailures++;
      web.set(u,{url:u,status:observed?"READ":status==="READ"?"UNAVAILABLE":status,coverage:observed?str(r.coverage,80):null});
    }else if(receipt.kind==="skill"){
      // Catalogue metadata and notes do not prove a skill was opened or executed.
      const id=str(r?.skillId,150);
      if(id&&r?.status==="LOADED")skillIds.add(id);
      if(r?.status==="AVAILABLE"&&str(r.document,30)&&str(r.id,150))skillIds.add(str(r.id,150)!);
    }
  }
  for(const repo of repos.values()){
    repo.treePages=mergeRanges(repo.treePages);repo.pathsListed=unique(repo.pathsListed);
    for(const f of repo.files){
      f.observedRanges=mergeRanges(f.observedRanges);
      f.fragmentLines=unique(f.fragmentLines).sort((a,b)=>a-b);
      f.searchMatches=unique(f.searchMatches).sort((a,b)=>a-b);f.searchQueries=unique(f.searchQueries);
      f.complete=f.totalLines!==null&&f.observedRanges.length===1&&f.observedRanges[0]![0]===1&&f.observedRanges[0]![1]===f.totalLines;
    }
    repo.completeContentFiles=repo.files.filter(f=>f.complete).length;
    repo.observedContentFiles=repo.files.filter(f=>f.observedRanges.length||f.fragmentLines.length).length;
    repo.unreviewedVisibleFiles=repo.visibleFiles!==null?Math.max(0,repo.visibleFiles-repo.completeContentFiles):null;
  }
  return {repositories:[...repos.values()],web:[...web.values()],loadedSkillIds:[...skillIds],repositoryFailures,webFailures,
    status:"PARTIAL_EVIDENCE_ONLY" as const,limitations:["Coverage is evidence returned, not human or model review of every file.","Tree listings and search scans are not full file reads; omitted, blocked or truncated material remains unverified.","No source or live runtime was independently verified by this report."]};
}

export function recordInvestigationMemory(raw:unknown,receipts:readonly InvestigationReceipt[]){
  const parsed=investigationMemoryArgs.safeParse(raw);
  if(!parsed.success)return {status:"REJECTED" as const,reason:"INVALID_NOTE"};
  const coverage=buildInvestigationCoverage(receipts);
  for(const f of parsed.data.findings??[]){
    const e=f.evidence;
    const owning=coverage.repositories.filter(repo=>repo.files.some(p=>p.path===e.path&&p.observedRanges.some(([start,end])=>start<=e.firstLine&&end>=e.lastLine)));
    if(owning.length!==1)return {status:"REJECTED" as const,reason:"UNVERIFIED_OR_AMBIGUOUS_LINE_REFERENCE"};
  }
  return {status:"SAVED" as const,trust:"MODEL_WORKING_NOTE_NOT_PROOF" as const,note:parsed.data};
}

/** Keep a deterministic rolling digest, then append as many recent intact raw
 * receipts as fit. Counts remain accurate even if detail is dropped; never
 * slice a serialized JSON object or silently portray a subset as complete. */
export function investigationContext(receipts:readonly InvestigationReceipt[],maxBytes=10000){
  const cap=Math.max(1000,Math.min(40000,Math.floor(Number.isFinite(maxBytes)?maxBytes:10000)));
  const coverage=buildInvestigationCoverage(receipts);
  const latest=[...receipts].reverse().find(r=>r.kind==="memory"&&record(r.value)?.status==="SAVED");
  const note=latest?investigationMemoryArgs.safeParse(record(latest.value)?.note):null;
  const context={status:coverage.status,limitations:coverage.limitations,receiptCount:receipts.length,
    repositories:coverage.repositories.map(r=>({repo:r.repo,commit:r.commit,visibleFiles:r.visibleFiles,treeTruncated:r.treeTruncated,
      excludedEntries:r.excludedEntries,completeContentFiles:r.completeContentFiles,observedContentFiles:r.observedContentFiles,unreviewedVisibleFiles:r.unreviewedVisibleFiles,
      listedCount:r.pathsListed.length,treePages:r.treePages,files:r.files.map(f=>({path:f.path,rangeCount:f.observedRanges.length,ranges:f.observedRanges,complete:f.complete,totalLines:f.totalLines})),
      searchCount:r.searches.length,unavailableCount:r.unavailable.length,unavailable:r.unavailable,omittedFileDetails:0})),
    webCount:coverage.web.length,webFailures:coverage.webFailures,repositoryFailures:coverage.repositoryFailures,
    web:coverage.web,loadedSkillIds:coverage.loadedSkillIds,
    latestNote:note?.success?{trust:"MODEL_WORKING_NOTE_NOT_PROOF",note:note.data}:null as {trust:string;note:Note}|null,
    recent:[] as InvestigationReceipt[],omittedRecent:receipts.length,detailsTruncated:false};
  const recentCandidates=[...receipts].reverse().filter(r=>r.kind!=="memory").slice(0,8);
  for(const r of recentCandidates){
    if(bounded(r)>cap-1100)continue;
    context.recent.unshift(r);context.omittedRecent--;
    if(context.recent.length>1&&bounded(context.recent)>Math.max(Math.floor(cap/2),cap-1500)){context.recent.shift();context.omittedRecent++;break;}
  }
  while(bounded(context)>cap&&context.repositories.some(r=>r.files.length)){
    const r=context.repositories.find(r=>r.files.length)!;r.files.shift();r.omittedFileDetails++;context.detailsTruncated=true;
  }
  while(bounded(context)>cap&&context.repositories.some(r=>r.unavailable.length)){context.repositories.find(r=>r.unavailable.length)!.unavailable.pop();context.detailsTruncated=true;}
  while(bounded(context)>cap&&context.web.length){context.web.shift();context.detailsTruncated=true;}
  while(bounded(context)>cap&&context.recent.length>1){context.recent.shift();context.omittedRecent++;context.detailsTruncated=true;}
  if(bounded(context)>cap){context.latestNote=null;context.detailsTruncated=true;}
  while(bounded(context)>cap&&context.repositories.length){context.repositories.pop();context.detailsTruncated=true;}
  while(bounded(context)>cap&&context.recent.length){context.recent.shift();context.omittedRecent++;context.detailsTruncated=true;}
  if(bounded(context)>cap)return JSON.stringify({status:coverage.status,receiptCount:receipts.length,repositoryCount:coverage.repositories.length,webCount:coverage.web.length,detailsTruncated:true});
  return JSON.stringify(context);
}

/** Visible receipt-derived coverage. Never claim that reading bytes is a
 * complete audit or that code was executed. Keep it short for the chat UI. */
export function repositoryCoverageFooter(receipts:readonly InvestigationReceipt[]){
  if(!receipts.some(r=>r.kind==="github"&&record(r.value)?.status==="OK"))return null;
  const report=buildInvestigationCoverage(receipts);
  const lines=report.repositories.slice(0,2).map(r=>{
    const total=r.visibleFiles===null?"inventário total não confirmado":r.visibleFiles+" arquivos elegíveis";
    const remaining=r.unreviewedVisibleFiles===null?"não foi possível calcular os arquivos ainda não lidos integralmente":r.unreviewedVisibleFiles+" não lidos integralmente";
    return r.repo+" @ "+r.commit.slice(0,12)+": "+r.observedContentFiles+" arquivos com conteúdo observado, "+r.completeContentFiles+" integralmente lidos; "+total+", "+remaining+(r.treeTruncated?" (árvore truncada)":"")+".";
  });
  return lines.length?"**Cobertura observada:** "+lines.join(" ")+" Leitura de código não comprova execução ou auditoria integral.":null;
}
