import {z} from "zod";
import {publicPageTarget,publicPageFromMessage} from "../../shared/contracts/public-page.js";
import {assertPublicSearchQuery} from "../../shared/contracts/public-search-tool.js";
import {readPublicPage} from "../integrations/public-page/reader.js";
import {inspectObservedLinks} from "../integrations/public-page/observed-navigation.js";

export const investigationWebArgs=z.object({url:z.string().min(1).max(640),query:z.string().trim().min(3).max(240).optional()}).strict();
const observed=z.object({url:z.string().max(400),label:z.string().max(100)}).strict();
export const investigationWebResult=z.object({
  url:z.string().max(640),
  status:z.enum(["READ","UNAUTHORIZED_SOURCE","LOGIN_REQUIRED","BROWSER_ACCESS_RESTRICTED","REDIRECT_REQUIRED","RENDER_REQUIRED","UNAVAILABLE","ALREADY_READ"]),
  excerpt:z.string().max(2600).optional(),observedLinks:z.array(observed).max(4).optional(),
  coverage:z.enum(["EXTRACTED_TEXT","EXCERPT_ONLY"]).optional(),checkedAt:z.string().optional()
}).strict();
export type InvestigationWebResult=z.infer<typeof investigationWebResult>;
type Candidate={url:string;label:string;source:"OWNER_LINK"|"SEARCH_SOURCE"|"OBSERVED_LINK"|"OBSERVED_PAGE"};
export type InvestigationWebContext={
  /** Exact owner message, authorized by the caller under its task/session fence. */
  ownerText:string|null;
  /** Server-verified external receipts for this same task only, not model output. */
  externalResults:readonly unknown[];
  /** Previously confirmed result records of this reader, same task only. */
  priorResults:readonly InvestigationWebResult[];
  authorizedQuery?:string;
};
const restrictedPath=/\b(?:login|log[ -]?out|sign[ -]?(?:in|out|up)|register|oauth|admin|billing|payment|checkout|delete|remove|unsubscribe|subscribe|reset-password|password|token|secret|private|download)\b/i;
function safeUrl(value:unknown){
  if(typeof value!=="string"||value.length>640)return null;
  const url=publicPageTarget(value);
  if(!url)return null;
  try{
    const path=decodeURIComponent(url.pathname).replace(/[-_/]+/g," ");
    if(restrictedPath.test(path))return null;
  }catch{return null;}
  if(["github.com","drive.google.com","docs.google.com"].some(h=>url.hostname===h||url.hostname.endsWith("."+h)))return null;
  return url;
}
const label=(raw:unknown)=>typeof raw==="string"?[...raw].map(c=>c.charCodeAt(0)<32||c.charCodeAt(0)===127?" ":c).join("").slice(0,100):"";
const row=(x:unknown):Record<string,unknown>|null=>typeof x==="object"&&x!==null&&!Array.isArray(x)?x as Record<string,unknown>:null;
const blockedStatus=(x:unknown)=>x==="LOGIN_REQUIRED"||x==="BROWSER_ACCESS_RESTRICTED"||x==="SKIPPED_SAME_HOST";
const hostname=(raw:unknown)=>safeUrl(raw)?.hostname.replace(/^www\./,"");
function priorBlocked(externalResults:readonly unknown[],priorResults:readonly InvestigationWebResult[],ownerUrl:string|null){
  const blocked=new Set<string>();
  function add(raw:unknown){const h=hostname(raw);if(h)blocked.add(h);}
  for(const r of priorResults)if(blockedStatus(r.status))add(r.url);
  for(const raw of externalResults.slice(0,20)){
    const envelope=row(raw),result=row(envelope?.result)??envelope;
    if(!result)continue;
    if(blockedStatus(result.status))add(result.url??result.requestedUrl??ownerUrl);
    for(const rawPage of Array.isArray(result.researchPages)?result.researchPages:[]){
      const page=row(rawPage);if(page&&blockedStatus(page.status))add(page.url);
    }
    const page=row(result.page);
    if(page&&(blockedStatus(page.status)||blockedStatus(page.followStatus)))add(page.requestedUrl??page.url);
  }
  return blocked;
}

/** Candidates are exact authorized source URLs or typed fields of already
 * verified public-search/page receipts. Never extract a URL from arbitrary
 * snippets, model text, error text, or an unverified search link. */
export function investigationWebCandidates(ownerText:string|null,externalResults:readonly unknown[],priorResults:readonly InvestigationWebResult[]){
  const owner=ownerText?publicPageFromMessage(ownerText):null;
  const candidates=new Map<string,Candidate>(),blocked=priorBlocked(externalResults,priorResults,owner);
  function add(raw:unknown,description:unknown,source:Candidate["source"]){
    const url=safeUrl(raw);
    if(!url||blocked.has(hostname(url.href)!)||candidates.has(url.href)||candidates.size>=32)return;
    candidates.set(url.href,{url:url.href,label:label(description),source});
  }
  if(owner)add(owner,"Owner's requested page","OWNER_LINK");
  function links(raw:unknown,current:URL){
    if(!Array.isArray(raw))return;
    const parsed=raw.slice(0,12).flatMap(x=>{const p=observed.safeParse(x);return p.success?[p.data]:[];});
    for(const link of inspectObservedLinks(parsed,current))add(link.url,link.label,"OBSERVED_LINK");
  }
  function page(raw:unknown){
    const p=row(raw),current=safeUrl(p?.url);
    if(!p||!current||typeof p.excerpt!=="string"||!p.excerpt||blockedStatus(p.status)||blockedStatus(p.followStatus))return;
    add(p.url,"Previously observed page","OBSERVED_PAGE");
    links(p.observedLinks,current);
  }
  for(const raw of externalResults.slice(0,20)){
    const envelope=row(raw),result=row(envelope?.result)??envelope;
    if(!result)continue;
    if(envelope?.action&&envelope.action!=="web.publicSearch"&&envelope.action!=="web.publicPage")continue;
    if(result.status==="SOURCES_AVAILABLE"&&Array.isArray(result.sources)){
      for(const rawSource of result.sources.slice(0,8)){
        const s=row(rawSource);if(s) add(s.url,s.title,"SEARCH_SOURCE");
      }
    }
    if(Array.isArray(result.researchPages))for(const p of result.researchPages.slice(0,8))if(row(p)?.status==="READ")page(p);
    page(result.page);
    page(result);
  }
  for(const r of priorResults.slice(0,40))if(r.status==="READ")page(r);
  return [...candidates.values()];
}

const login=/^(?:please sign in|sign in to continue|login required|faça login|inicie sess[aã]o)/i;
const denied=/^(?:access denied|forbidden|too many requests|verify (?:that )?you are human|captcha|checking your browser|just a moment|human verification)/i;
const shell=/^(?:please enable javascript|you need to enable javascript|enable javascript|loading[.… ]*$|carregando[.… ]*$)/i;

/** Read via the existing pinning/validation transport; no redirect, credentials,
 * forms, private destination, or browser escalation. Query is local excerpt
 * selection only, and must be a substring of an already authorized query. */
export async function readInvestigationWeb(input:unknown,context:InvestigationWebContext,read=readPublicPage):Promise<InvestigationWebResult>{
  const parsed=investigationWebArgs.safeParse(input);
  if(!parsed.success)return {url:"",status:"UNAUTHORIZED_SOURCE"};
  const url=safeUrl(parsed.data.url);
  if(!url||!investigationWebCandidates(context.ownerText,context.externalResults,context.priorResults).some(c=>c.url===url.href))
    return {url:url?.href??"",status:"UNAUTHORIZED_SOURCE"};
  const approved=context.authorizedQuery&&assertPublicSearchQuery(context.authorizedQuery);
  const query=approved&&approved.ok?approved.query:undefined;
  const requested=parsed.data.query;
  const excerptQuery=requested&&query&&query.toLowerCase().includes(requested.toLowerCase())?requested:query;
  // Allow source revisits for a changed focus, but reuse prior evidence when
  // no narrower query was authorized. No blind retry of unavailable pages.
  if(context.priorResults.some(r=>r.url===url.href&&r.status!=="READ"&&r.status!=="ALREADY_READ"))
    return {url:url.href,status:"ALREADY_READ"};
  if((!requested||excerptQuery!==requested)&&context.priorResults.some(r=>r.url===url.href&&r.status==="READ"))
    return context.priorResults.find(r=>r.url===url.href&&r.status==="READ")!;
  try{
    const p=await read(url.href,{query:excerptQuery,collectLinks:true});
    if(p.url!==url.href)return {url:url.href,status:"UNAVAILABLE"};
    const text=p.excerpt.trim();
    if(login.test(text))return {url:url.href,status:"LOGIN_REQUIRED"};
    if(denied.test(text))return {url:url.href,status:"BROWSER_ACCESS_RESTRICTED"};
    if(!text||shell.test(text))return {url:url.href,status:"RENDER_REQUIRED"};
    const links=inspectObservedLinks(p.observedLinks??[],url).filter(l=>!!safeUrl(l.url)).slice(0,4);
    // Stay below the existing 4096-byte serialized brain receipt even when
    // text contains multibyte characters and JSON escapes.
    const result:InvestigationWebResult={url:url.href,status:"READ",excerpt:text.slice(0,2600),coverage:p.coverage,checkedAt:new Date().toISOString(),observedLinks:links};
    while(Buffer.byteLength(JSON.stringify(result))>3000&&result.excerpt!.length>160)result.excerpt=result.excerpt!.slice(0,Math.floor(result.excerpt!.length*0.8));
    if(result.excerpt!==text)result.coverage="EXCERPT_ONLY";
    while(Buffer.byteLength(JSON.stringify(result))>3000&&links.length)links.pop();
    return investigationWebResult.parse(result);
  }catch(error){
    const code=error instanceof Error?error.message:"";
    return {url:url.href,status:code==="PUBLIC_PAGE_ACCESS_RESTRICTED"?"BROWSER_ACCESS_RESTRICTED":
      code==="PUBLIC_PAGE_REDIRECT_REQUIRED"?"REDIRECT_REQUIRED":code==="PUBLIC_PAGE_NO_USABLE_TEXT"?"RENDER_REQUIRED":"UNAVAILABLE"};
  }
}
