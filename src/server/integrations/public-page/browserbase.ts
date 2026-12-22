// Browserbase's documented Session REST API + browser-native CDP. No SDK
// installation, additional AI model, persistent cookies, or automated actions.
import {z} from "zod";
import {publicPageTarget} from "../../../shared/contracts/public-page.js";
import {assertPublicPageDestination,readPublicBrowserSnapshot} from "./reader.js";

type Env=Record<string,string|undefined>;
const base="https://api.browserbase.com/v1/sessions";
const unavailable={status:"UNAVAILABLE" as const};
const sessionSchema=z.object({id:z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  projectId:z.string(),connectUrl:z.string().url()});
const messageSchema=z.object({id:z.number().optional(),sessionId:z.string().optional(),
  method:z.string().optional(),params:z.unknown().optional(),result:z.unknown().optional(),error:z.unknown().optional()});
const requestSchema=z.object({requestId:z.string(),request:z.object({url:z.string(),method:z.string()}),
  resourceType:z.string(),redirectedRequestId:z.string().optional()});

export function browserbaseConfig(env:Env){
  // This lane has no browser-provider cost ledger. Only an explicitly
  // authorized included/no-marginal-charge project may enter it; a key alone
  // is not evidence of such an arrangement.
  if(env.AION_BROWSER_ENABLED==="0"||env.AION_BROWSERBASE_INCLUDED_USAGE!=="1"||!env.BROWSERBASE_API_KEY||
    !env.BROWSERBASE_PROJECT_ID)return null;
  if(!/^[a-zA-Z0-9_-]{1,100}$/.test(env.BROWSERBASE_PROJECT_ID)||
    (env.BROWSERBASE_RISK_POLICY_ID&&!/^[a-zA-Z0-9_-]{1,100}$/.test(env.BROWSERBASE_RISK_POLICY_ID)))return null;
  return {key:env.BROWSERBASE_API_KEY,project:env.BROWSERBASE_PROJECT_ID,riskPolicy:env.BROWSERBASE_RISK_POLICY_ID};
}

async function renderWithCdp(connectUrl:string,target:URL,snapshot?:string){
  const url=new URL(connectUrl);
  if(url.protocol!=="wss:"||!/(^|\.)browserbase\.com$/i.test(url.hostname)||url.username||url.password)
    throw Error("BROWSERBASE_ENDPOINT_INVALID");
  const socket=new WebSocket(url.href);
  const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(reason:Error)=>void}>();
  let seq=0,sessionId:string|undefined,requests=0,stopped=false;
  const deadline=AbortSignal.timeout(10000);
  const rejectAll=()=>{if(stopped)return;stopped=true;for(const p of pending.values())p.reject(Error("BROWSERBASE_CONNECTION_CLOSED"));pending.clear();if(socket.readyState===WebSocket.OPEN||socket.readyState===WebSocket.CONNECTING)socket.close();};
  deadline.addEventListener("abort",rejectAll,{once:true});
  const call=(method:string,params:Record<string,unknown>={},session?:string)=>new Promise<unknown>((resolve,reject)=>{
    if(stopped||socket.readyState!==WebSocket.OPEN){reject(Error("BROWSERBASE_CONNECTION_CLOSED"));return;}
    const id=++seq;pending.set(id,{resolve,reject});
    try{socket.send(JSON.stringify({id,method,params,...(session?{sessionId:session}:{})}));}
    catch{pending.delete(id);reject(Error("BROWSERBASE_CONNECTION_CLOSED"));}
  });
  const scoped=(method:string,params:Record<string,unknown>={})=>call(method,params,sessionId);
  socket.addEventListener("message",event=>{
    try{
      if(typeof event.data!=="string"||Buffer.byteLength(event.data)>1024*1024){rejectAll();return;}
      const frame=messageSchema.parse(JSON.parse(event.data));
      if(frame.id!==undefined){
        const p=pending.get(frame.id);pending.delete(frame.id);
        if(frame.error!==undefined)p?.reject(Error("BROWSERBASE_CDP_ERROR"));else p?.resolve(frame.result);
      }else if(frame.method==="Fetch.requestPaused"&&frame.sessionId===sessionId){
        const paused=requestSchema.parse(frame.params);
        const requestUrl=publicPageTarget(paused.request.url);
        const allowed=snapshot===undefined&&++requests<=12&&paused.request.method==="GET"&&!paused.redirectedRequestId&&
          !!requestUrl&&requestUrl.origin===target.origin&&
          (paused.resourceType!=="Document"||requestUrl.href===target.href);
        void scoped(allowed?"Fetch.continueRequest":"Fetch.failRequest",{requestId:paused.requestId,
          ...(!allowed?{errorReason:"BlockedByClient"}:{})}).catch(rejectAll);
      }
    }catch{rejectAll();}
  });
  socket.addEventListener("close",rejectAll,{once:true});
  try{
    await new Promise<void>((resolve,reject)=>{
      if(socket.readyState===WebSocket.OPEN){resolve();return;}
      socket.addEventListener("open",()=>resolve(),{once:true});
      socket.addEventListener("error",()=>reject(Error("BROWSERBASE_CONNECTION_FAILED")),{once:true});
      deadline.addEventListener("abort",()=>reject(Error("BROWSERBASE_TIMEOUT")),{once:true});
    });
    const targets=z.object({targetInfos:z.array(z.object({targetId:z.string(),type:z.string(),url:z.string()}))})
      .parse(await call("Target.getTargets"));
    const initial=targets.targetInfos.find(info=>info.type==="page"&&info.url==="about:blank");
    if(!initial)throw Error("BROWSERBASE_FRESH_PAGE_REQUIRED");
    sessionId=z.object({sessionId:z.string()}).parse(await call("Target.attachToTarget",{targetId:initial.targetId,flatten:true})).sessionId;
    await scoped("Page.enable");
    await scoped("Network.enable");
    await scoped("Network.setBypassServiceWorker",{bypass:true});
    await scoped("Fetch.enable",{patterns:[{urlPattern:"*",requestStage:"Request"}]});
    await scoped("Page.addScriptToEvaluateOnNewDocument",{source:
      "Object.defineProperty(window,'open',{value:()=>null,writable:false,configurable:false});"});
    if(snapshot!==undefined){
      // Stay on about:blank; the remote browser never resolves or opens the
      // user URL. Fetch interception denies all requests in this lane.
      const frame=z.object({frameTree:z.object({frame:z.object({id:z.string(),url:z.literal("about:blank")})})})
        .parse(await scoped("Page.getFrameTree")).frameTree.frame;
      await scoped("Page.setDocumentContent",{frameId:frame.id,html:snapshot});
    }else{
      const nav=z.object({errorText:z.string().optional()}).parse(await scoped("Page.navigate",{url:target.href}));
      if(nav.errorText)throw Error("BROWSERBASE_NAVIGATION_FAILED");
    }
    const dom=z.object({result:z.object({value:z.object({url:z.string(),excerpt:z.string(),password:z.boolean(),challenge:z.boolean()})})});
    // Fixed browser observation only. Untrusted page text never selects methods
    // or supplies executed JS. Do not type into or submit forms.
    for(let attempt=0;attempt<5;attempt++){
      const result=dom.parse(await scoped("Runtime.evaluate",{returnByValue:true,expression:
        `({url:location.href,excerpt:(document.body?.innerText??'').slice(0,1800),password:!!document.querySelector('input[type=password]'),challenge:/captcha|verify you are human|checking your browser|verify that you are human/i.test(document.title+' '+(document.body?.innerText??'').slice(0,500))})` })).result.value;
      if(result.url!==(snapshot===undefined?target.href:"about:blank"))return unavailable;
      if(result.password)return {status:"LOGIN_REQUIRED" as const};
      if(result.challenge)return unavailable;
      if(result.excerpt.trim()&&!/^(loading|carregando|please enable javascript|you need to enable javascript)/i.test(result.excerpt.trim()))
        return snapshot===undefined?
          {url:target.href,excerpt:result.excerpt.trim(),checkedAt:new Date().toISOString(),coverage:"RENDERED_EXCERPT" as const}:
          {url:target.href,mediaType:"text/html" as const,excerpt:result.excerpt.trim(),checkedAt:new Date().toISOString(),coverage:"EXCERPT_ONLY" as const};
      await new Promise(resolve=>setTimeout(resolve,300));
    }
    return unavailable;
  }finally{deadline.removeEventListener("abort",rejectAll);rejectAll();}
}

export async function renderBrowserbasePage(raw:string,env:Env,send:typeof fetch=fetch,
  deps:{snapshot?:typeof readPublicBrowserSnapshot;assertDestination?:typeof assertPublicPageDestination;render?:typeof renderWithCdp}={}){
  const target=publicPageTarget(raw),cfg=browserbaseConfig(env);
  if(!target||!cfg)return unavailable;
  let sessionId:string|undefined;
  const headers={"content-type":"application/json","X-BB-API-Key":cfg.key};
  try{
    const snapshot=cfg.riskPolicy?undefined:await (deps.snapshot??readPublicBrowserSnapshot)(target.href);
    if(cfg.riskPolicy)await (deps.assertDestination??assertPublicPageDestination)(target);
    const response=await send(base,{method:"POST",headers,credentials:"omit",redirect:"error",signal:AbortSignal.timeout(5000),
      body:JSON.stringify({projectId:cfg.project,timeout:60,keepAlive:false,proxies:false,
        browserSettings:{allowedDomains:[target.hostname],...(cfg.riskPolicy?{riskPolicyId:cfg.riskPolicy}:{}),solveCaptchas:false,
          recordSession:false,logSession:false,advancedStealth:false,ignoreCertificateErrors:false}})});
    if(response.status!==201){await response.body?.cancel();return unavailable;}
    const rawSession:unknown=await response.json();
    const idOnly=z.object({id:z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/)}).safeParse(rawSession);
    if(idOnly.success)sessionId=idOnly.data.id;
    const session=sessionSchema.parse(rawSession);
    if(session.projectId!==cfg.project)return unavailable;
    return await (deps.render??renderWithCdp)(session.connectUrl,target,snapshot);
  }catch{return unavailable;}
  finally{
    if(sessionId)try{
      const released=await send(base+"/"+encodeURIComponent(sessionId),{method:"POST",headers,
        credentials:"omit",redirect:"error",signal:AbortSignal.timeout(3000),body:JSON.stringify({status:"REQUEST_RELEASE"})});
      await released.body?.cancel();
    }catch{/* provider timeout is bounded to 60 seconds; do not start another session */}
  }
}
