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
    if(!(error instanceof Error)||error.message!=="PUBLIC_PAGE_NO_USABLE_TEXT")return {status:"UNAVAILABLE" as const};
  }
  return attempted?unavailableEvidence():renderPublicPage(url,env,send,goal);
}
