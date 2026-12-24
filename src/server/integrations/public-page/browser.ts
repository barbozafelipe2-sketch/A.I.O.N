import {z} from "zod";
import {publicPageTarget} from "../../../shared/contracts/public-page.js";
import {readPublicPage} from "./reader.js";
import {browserbaseConfig,renderBrowserbasePage} from "./browserbase.js";
import type {PublicBrowserGoal} from "./observed-navigation.js";

type Env=Record<string,string|undefined>;
const result=z.object({status:z.enum(["OK","LOGIN_REQUIRED","UNAVAILABLE"]),finalUrl:z.string(),
  excerpt:z.string().max(1800).optional(),costMicros:z.literal(0),isolated:z.literal(true)}).strict();
const login=/^(?:please sign in|sign in to continue|login required|faça login|inicie sess[aã]o)/i;
const shell=/^(?:please enable javascript|you need to enable javascript|enable javascript|loading[.… ]*$|carregando[.… ]*$)/i;

export function publicRendererEndpoint(env:Env){
  if(env.AION_BROWSER_ENABLED==="0"||!env.AION_BROWSER_ENDPOINT||!env.AION_BROWSER_TOKEN)return null;
  try{
    const url=new URL(env.AION_BROWSER_ENDPOINT);
    return url.protocol==="https:"&&!url.username&&!url.password&&!url.search&&!url.hash?url:null;
  }catch{return null;}
}

// Only a separately approved, zero-marginal-cost renderer. No chat/session credentials.
export async function renderPublicPage(raw:string,env:Env,send:typeof fetch=fetch,goal?:PublicBrowserGoal){
  const target=publicPageTarget(raw);
  const unavailable={status:"UNAVAILABLE" as const};
  const endpoint=publicRendererEndpoint(env);
  if(!target)return unavailable;
  if(!endpoint)return browserbaseConfig(env)?renderBrowserbasePage(raw,env,send,{},goal):unavailable;
  try{
    const response=await send(endpoint,{method:"POST",redirect:"error",credentials:"omit",signal:AbortSignal.timeout(5000),
      headers:{"content-type":"application/json",authorization:"Bearer "+env.AION_BROWSER_TOKEN},
      body:JSON.stringify({url:target.href,session:"EPHEMERAL",policy:"PUBLIC_HTTPS_SAME_ORIGIN_GET_ONLY",
        maxCostMicros:0,timeoutMs:4000,maxRequests:12,maxBytes:1500000,redirects:0,forms:false,downloads:false})});
    if(response.status!==200||!response.body){await response.body?.cancel();return unavailable;}
    const reader=response.body.getReader(),chunks:Buffer[]=[];
    let bytes=0;
    try{
      for(;;){
        const {done,value}=await reader.read();
        if(done)break;
        if((bytes+=value.length)>12000)return unavailable;
        chunks.push(Buffer.from(value));
      }
    }finally{await reader.cancel();}
    const data=result.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if(data.finalUrl!==target.href)return unavailable;
    const excerpt=data.excerpt?.trim();
    if(data.status==="LOGIN_REQUIRED"||login.test(excerpt??""))return {status:"LOGIN_REQUIRED" as const};
    if(data.status!=="OK"||!excerpt||shell.test(excerpt))return unavailable;
    return {url:data.finalUrl,excerpt,checkedAt:new Date().toISOString(),coverage:"RENDERED_EXCERPT" as const};
  }catch{return unavailable;}
}
const unavailableEvidence=()=>({status:"UNAVAILABLE" as const});
export async function pageEvidence(url:string,env:Env,read=readPublicPage,send:typeof fetch=fetch,
  preferRendered=false,goal?:PublicBrowserGoal){
  // A semantic navigation request is not just a static-reader fallback.
  // Attempt a configured renderer even when the HTML already contains text.
  // A failed renderer may fall back to static extraction, never a second
  // browser session or a claimed rendered result.
  const attempted=preferRendered&&!!(publicRendererEndpoint(env)||browserbaseConfig(env));
  if(attempted){
    const rendered=await renderPublicPage(url,env,send,goal);
    if(!("status" in rendered)||rendered.status!=="UNAVAILABLE")return rendered;
  }
  try{
    const page=await read(url);
    if(login.test(page.excerpt))return {status:"LOGIN_REQUIRED" as const};
    if(page.mediaType!=="text/html"||!shell.test(page.excerpt))return {...page,checkedAt:new Date().toISOString()};
  }catch(error){
    if(error instanceof Error&&error.message==="PUBLIC_PAGE_ACCESS_RESTRICTED")return {status:"BROWSER_ACCESS_RESTRICTED" as const};
    if(!(error instanceof Error)||error.message!=="PUBLIC_PAGE_NO_USABLE_TEXT")return {status:"UNAVAILABLE" as const};
  }
  return attempted?unavailableEvidence():renderPublicPage(url,env,send,goal);
}

// Multiple cheap public HTTPS reads, one optional rendered session. A denied
// source is not a reason to bypass its controls: move to another source.
type ResearchPage={url:string;status:"READ"|"RENDER_REQUIRED"|"UNAVAILABLE"|"LOGIN_REQUIRED"|"BROWSER_ACCESS_RESTRICTED"|"SKIPPED_SAME_HOST";excerpt?:string;coverage?:string;checkedAt?:string};
export async function readResearchSources(urls:string[],env:Env,query:string,goal?:PublicBrowserGoal,
  read:(url:string,query:string)=>ReturnType<typeof readPublicPage>=(url,query)=>readPublicPage(url,{query}),
  render:typeof renderPublicPage=renderPublicPage){
  const targets=[...new Set(urls.map(url=>publicPageTarget(url)?.href).filter((x):x is string=>!!x))].slice(0,5);
  const groups=new Map<string,string[]>();
  for(const url of targets){
    const host=new URL(url).hostname,group=groups.get(host)??[];
    if(group.length<2)groups.set(host,[...group,url]);
  }
  const checked=await Promise.all([...groups.values()].map(async group=>{
    const results:ResearchPage[]=[];let refused=false;
    for(const url of group){
      if(refused){results.push({url,status:"SKIPPED_SAME_HOST"});continue;}
      try{
        const page=await read(url,query);
        const text=page.excerpt.trim();
        if(login.test(text)){results.push({url,status:"LOGIN_REQUIRED"});refused=true;}
        else if(/^(?:access denied|forbidden|too many requests|verify (?:you are|that you are) human|captcha|checking your browser)/i.test(text)){
          results.push({url,status:"BROWSER_ACCESS_RESTRICTED"});refused=true;
        }else if(!text||shell.test(text))results.push({url,status:"RENDER_REQUIRED"});
        else results.push({url,status:"READ",excerpt:text.slice(0,1400),coverage:text.length>1400?"EXCERPT_ONLY":page.coverage,checkedAt:new Date().toISOString()});
      }catch(error){
        const code=error instanceof Error?error.message:"";
        if(code==="PUBLIC_PAGE_ACCESS_RESTRICTED"){results.push({url,status:"BROWSER_ACCESS_RESTRICTED"});refused=true;}
        else results.push({url,status:["PUBLIC_PAGE_NO_USABLE_TEXT","PUBLIC_PAGE_REDIRECT_REQUIRED"].includes(code)?"RENDER_REQUIRED":"UNAVAILABLE"});
      }
    }
    return results;
  }));
  const pages=checked.flat().sort((a,b)=>targets.indexOf(a.url)-targets.indexOf(b.url));
  // Do not start a session just to repeat useful static results. A directory
  // may still need rendering when its public results were not present in HTML.
  const localDetails=(text:string)=>/\b\d{1,6}\s+[\p{L} .'-]{2,40}\s(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive)\b|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/iu.test(text);
  const useful=pages.some(page=>page.status==="READ"&&(!goal||localDetails(page.excerpt??"")));
  const blockedHosts=new Set(pages.filter(page=>page.status==="LOGIN_REQUIRED"||page.status==="BROWSER_ACCESS_RESTRICTED").map(page=>new URL(page.url).hostname));
  const candidate=!useful?pages.find(page=>page.status==="RENDER_REQUIRED"&&!blockedHosts.has(new URL(page.url).hostname))??
    (goal?pages.find(page=>page.status==="READ"&&!blockedHosts.has(new URL(page.url).hostname)):undefined):undefined;
  const rendered=candidate&&!!(publicRendererEndpoint(env)||browserbaseConfig(env))?await render(candidate.url,env,undefined,goal):undefined;
  return {pages,...(rendered?{rendered}:{})};
}
