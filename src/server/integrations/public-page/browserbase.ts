// Browserbase's documented Session REST API + browser-native CDP. No SDK
// installation, additional AI model, persistent cookies, or automated actions.
import {z} from "zod";
import {publicPageTarget} from "../../../shared/contracts/public-page.js";
import {assertPublicPageDestination} from "./reader.js";
import {canonicalNavigationHosts,createNavigationPolicy} from "./navigation-policy.js";
import {chooseObservedLocalLink,choosePublicDirectorySearch,inspectObservedLinks,inspectObservedFields,type PublicBrowserGoal} from "./observed-navigation.js";

type Env=Record<string,string|undefined>;
const base="https://api.browserbase.com/v1/sessions";
const unavailable={status:"UNAVAILABLE" as const};
const restricted={status:"BROWSER_ACCESS_RESTRICTED" as const};
const sessionSchema=z.object({id:z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  projectId:z.string(),connectUrl:z.string().url(),riskPolicy:z.object({id:z.string()}).nullish()});
const messageSchema=z.object({id:z.number().optional(),sessionId:z.string().optional(),
  method:z.string().optional(),params:z.unknown().optional(),result:z.unknown().optional(),error:z.unknown().optional()});
const requestSchema=z.object({requestId:z.string(),frameId:z.string(),request:z.object({url:z.string(),method:z.string(),headers:z.record(z.string(),z.string()).optional()}),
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

export async function renderWithCdp(connectUrl:string,target:URL,assertDestination=assertPublicPageDestination,goal?:PublicBrowserGoal){
  const url=new URL(connectUrl);
  if(url.protocol!=="wss:"||!/(^|\.)browserbase\.com$/i.test(url.hostname)||url.username||url.password)
    throw Error("BROWSERBASE_ENDPOINT_INVALID");
  const socket=new WebSocket(url.href);
  const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(reason:Error)=>void}>();
  let seq=0,sessionId:string|undefined,stopped=false,topFrame:string|undefined,policy:ReturnType<typeof createNavigationPolicy>|undefined;
  let initialEvidence:{url:string;excerpt:string}|null=null;
  const partial=(status:"UNAVAILABLE"|"BROWSER_ACCESS_RESTRICTED"|"LOGIN_REQUIRED")=>initialEvidence?{
    ...initialEvidence,...(initialEvidence.url!==target.href?{requestedUrl:target.href}:{}),checkedAt:new Date().toISOString(),
    coverage:"RENDERED_EXCERPT" as const,followStatus:status}:null;
  const documentResponses=new Map<string,number>();
  const deadline=AbortSignal.timeout(goal?30000:20000);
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
        if(!policy){rejectAll();return;}
        const active=policy;
        // The request remains paused until the destination policy resolves.
        void active.admit(paused).then(allowed=>scoped(allowed?"Fetch.continueRequest":"Fetch.failRequest",{
          requestId:paused.requestId,...(allowed?{headers:active.headers(paused.request.headers)}:{errorReason:"BlockedByClient"})
        })).catch(rejectAll);
      }else if(frame.method==="Page.navigatedWithinDocument"&&frame.sessionId===sessionId){
        const change=z.object({frameId:z.string(),url:z.string()}).safeParse(frame.params);
        if(change.success&&change.data.frameId===topFrame)policy?.withinDocument(change.data.url);
      }else if(frame.method==="Network.responseReceived"&&frame.sessionId===sessionId){
        const received=z.object({type:z.string(),frameId:z.string().optional(),response:z.object({url:z.string(),status:z.number()})}).safeParse(frame.params);
        if(received.success&&received.data.type==="Document"&&received.data.frameId===topFrame&&policy?.wasAdmitted(received.data.response.url))
          documentResponses.set(received.data.response.url,received.data.response.status);
      }else if(frame.method==="Target.attachedToTarget"&&frame.sessionId===sessionId){
        // Child targets (workers, OOPIFs, popups) are paused before execution.
        // They cannot inherit a top-frame permit.
        const child=z.object({targetInfo:z.object({targetId:z.string()})}).parse(frame.params);
        void call("Target.closeTarget",{targetId:child.targetInfo.targetId}).catch(rejectAll);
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
    const frameTree=z.object({frameTree:z.object({frame:z.object({id:z.string()})})}).parse(await scoped("Page.getFrameTree"));
    topFrame=frameTree.frameTree.frame.id;
    policy=createNavigationPolicy(target,topFrame,assertDestination);
    await scoped("Target.setAutoAttach",{autoAttach:true,waitForDebuggerOnStart:true,flatten:true});
    await scoped("Network.enable");
    await scoped("Network.setBypassServiceWorker",{bypass:true});
    await scoped("Network.setBlockedURLs",{urls:["ws://*","wss://*"]});
    await scoped("Fetch.enable",{patterns:[{urlPattern:"*",requestStage:"Request"}]});
    await scoped("Page.addScriptToEvaluateOnNewDocument",{source:
      "Object.defineProperty(window,'open',{value:()=>null,writable:false,configurable:false});"});
    const nav=z.object({errorText:z.string().optional()}).parse(await scoped("Page.navigate",{url:target.href}));
    if(nav.errorText)return policy.blocked()?restricted:unavailable;
    const dom=z.object({result:z.object({value:z.object({url:z.string(),excerpt:z.string(),password:z.boolean(),challenge:z.boolean(),ready:z.string(),
      links:z.array(z.object({url:z.string(),label:z.string()})).max(48).default([]),
      fields:z.array(z.object({name:z.string(),label:z.string(),type:z.string()})).max(24).default([]),
      searchForms:z.array(z.object({action:z.string(),method:z.string(),field:z.object({name:z.string(),label:z.string(),type:z.string()}),controlCount:z.number().int()})).max(8).default([])})})});
    // Fixed browser observation only. Untrusted page text never selects methods
    // or supplies executed JS. Do not type into or submit forms.
    let previous="",followAttempted=false,searchAttempted=false,priorUrl:string|null=null;
    for(let attempt=0;attempt<(goal?24:16);attempt++){
      const result=dom.parse(await scoped("Runtime.evaluate",{returnByValue:true,expression:
        `(()=>{const visible=e=>e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';const clip=(v,n)=>String(v??'').slice(0,n);
        return {url:location.href,ready:document.readyState,excerpt:(document.body?.innerText??'').slice(0,1800),password:!!document.querySelector('input[type=password]'),
        challenge:/verify (?:that )?you are human|checking your browser|just a moment|human verification|access denied|attention required/i.test(document.title+' '+(document.body?.innerText??'').slice(0,350))||!!document.querySelector('iframe[src*="captcha"],input[name="captcha"]'),
        links:Array.from(document.querySelectorAll('a[href]')).filter(visible).slice(0,48).map(a=>({url:clip(a.href,2048),label:clip(a.innerText||a.getAttribute('aria-label'),100)})),
        fields:Array.from(document.querySelectorAll('form input,form textarea,form select')).filter(visible).slice(0,24).map(e=>({name:clip(e.name,80),type:clip(e.type,30),label:clip(Array.from(e.labels??[]).map(l=>l.innerText).join(' ')||e.getAttribute('aria-label')||e.getAttribute('placeholder'),100)})),
        searchForms:Array.from(document.forms).filter(visible).slice(0,8).flatMap(form=>{const controls=Array.from(form.elements).filter(e=>!['submit','button','reset'].includes(e.type));if(controls.length!==1||!visible(controls[0]))return [];const e=controls[0];return [{action:clip(form.action,2048),method:clip(form.method,10),controlCount:controls.length,field:{name:clip(e.name,80),type:clip(e.type,30),label:clip(Array.from(e.labels??[]).map(l=>l.innerText).join(' ')||e.getAttribute('aria-label')||e.getAttribute('placeholder'),100)}}];})};})()` })).result.value;
      // Page.navigate may acknowledge before the first document is committed.
      if(result.url==="about:blank"){await new Promise(resolve=>setTimeout(resolve,300));continue;}
      if(policy.blocked()||result.url==="https://www.browserbase.com/navigation-blocked")return partial("BROWSER_ACCESS_RESTRICTED")??restricted;
      if((followAttempted||searchAttempted)&&priorUrl===result.url){await new Promise(resolve=>setTimeout(resolve,300));continue;}
      if(result.url!==policy.finalUrl()){
        if(policy.wasAdmitted(result.url)){await new Promise(resolve=>setTimeout(resolve,300));continue;}
        return partial("BROWSER_ACCESS_RESTRICTED")??restricted;
      }
      const httpStatus=documentResponses.get(policy.networkDocumentUrl()??result.url);
      if(httpStatus===401)return partial("LOGIN_REQUIRED")??{status:"LOGIN_REQUIRED" as const};
      if(httpStatus===403||httpStatus===429)return partial("BROWSER_ACCESS_RESTRICTED")??restricted;
      if(httpStatus===undefined||httpStatus<200||httpStatus>=300){
        if(httpStatus!==undefined&&httpStatus>=400)return partial("UNAVAILABLE")??unavailable;
        await new Promise(resolve=>setTimeout(resolve,300));continue;
      }
      if(result.password)return partial("LOGIN_REQUIRED")??{status:"LOGIN_REQUIRED" as const};
      if(result.challenge)return partial("BROWSER_ACCESS_RESTRICTED")??restricted;
      const excerpt=result.excerpt.trim();
      const usable=excerpt&&!/^(loading|carregando|please enable javascript|you need to enable javascript)/i.test(excerpt);
      // Avoid returning the initial shell or a stale pre-redirect page. Wait
      // for a stable usable observation after the admitted navigation.
      if(usable&&result.ready!=="loading"&&previous===result.url+"\n"+excerpt){
        const current=new URL(result.url);
        const links=inspectObservedLinks(result.links,current),fields=inspectObservedFields(result.fields);
        if(goal?.kind==="LOCATE_PLACES"&&!searchAttempted){
          const form=choosePublicDirectorySearch(result.searchForms,current,goal,excerpt);
          if(form&&policy.permitObservedSearch(form.url,form.action,form.field)){
            initialEvidence={url:result.url,excerpt:excerpt.slice(0,500)};
            priorUrl=result.url;searchAttempted=true;previous="";
            const next=z.object({errorText:z.string().optional()}).parse(await scoped("Page.navigate",{url:form.url}));
            if(next.errorText)return partial(policy.blocked()?"BROWSER_ACCESS_RESTRICTED":"UNAVAILABLE")??unavailable;
            continue;
          }
        }
        if(goal?.kind==="LOCATE_PLACES"&&!followAttempted&&!searchAttempted){
          const link=chooseObservedLocalLink(links,current,excerpt);
          if(link&&policy.permitObservedLink(link.url)){
            initialEvidence={url:result.url,excerpt:excerpt.slice(0,500)};
            priorUrl=result.url;followAttempted=true;previous="";
            const next=z.object({errorText:z.string().optional()}).parse(await scoped("Page.navigate",{url:link.url}));
            if(next.errorText)return partial(policy.blocked()?"BROWSER_ACCESS_RESTRICTED":"UNAVAILABLE")??unavailable;
            continue;
          }
        }
        return {url:result.url,...(result.url!==target.href?{requestedUrl:target.href}:{}),excerpt:initialEvidence?excerpt.slice(0,1300):excerpt,
          ...(initialEvidence?{priorPage:initialEvidence}:{}),
          ...(searchAttempted?{publicDirectorySearch:true}:{}),
          ...(links.length?{observedLinks:links.filter(l=>l.url.length<=400).slice(0,3)}:{}),
          ...(fields.length?{observedFormFields:fields.slice(0,3)}:{}),
          checkedAt:new Date().toISOString(),coverage:"RENDERED_EXCERPT" as const};
      }
      previous=usable?result.url+"\n"+excerpt:"";
      await new Promise(resolve=>setTimeout(resolve,500));
    }
    return partial("UNAVAILABLE")??unavailable;
  }catch(error){if(policy?.blocked())return partial("BROWSER_ACCESS_RESTRICTED")??restricted;const saved=partial("UNAVAILABLE");if(saved)return saved;throw error;}
  finally{deadline.removeEventListener("abort",rejectAll);rejectAll();}
}

export async function renderBrowserbasePage(raw:string,env:Env,send:typeof fetch=fetch,
  deps:{assertDestination?:typeof assertPublicPageDestination;render?:typeof renderWithCdp}={},goal?:PublicBrowserGoal){
  const target=publicPageTarget(raw),cfg=browserbaseConfig(env);
  if(!target||!cfg)return unavailable;
  let sessionId:string|undefined;
  const headers={"content-type":"application/json","X-BB-API-Key":cfg.key};
  try{
    // Browserbase confirmed default private/internal-network blocking on
    // every plan, with or without a Navigation Policy (22 Dec 2026).
    // The optional policy is an additional navigation control, not a
    // substitute for destination validation or the provider's network isolation.
    await (deps.assertDestination??assertPublicPageDestination)(target);
    const response=await send(base,{method:"POST",headers,credentials:"omit",redirect:"error",signal:AbortSignal.timeout(5000),
      body:JSON.stringify({projectId:cfg.project,timeout:60,keepAlive:false,proxies:false,
        browserSettings:{allowedDomains:canonicalNavigationHosts(target),...(cfg.riskPolicy?{riskPolicyId:cfg.riskPolicy}:{}),solveCaptchas:false,
          recordSession:false,logSession:false,advancedStealth:false,ignoreCertificateErrors:false}})});
    if(response.status!==201){await response.body?.cancel();return unavailable;}
    const rawSession:unknown=await response.json();
    const idOnly=z.object({id:z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/)}).safeParse(rawSession);
    if(idOnly.success)sessionId=idOnly.data.id;
    const session=sessionSchema.parse(rawSession);
    if(session.projectId!==cfg.project)return unavailable;
    if(cfg.riskPolicy&&session.riskPolicy?.id!==cfg.riskPolicy)return unavailable;
    return await (deps.render?deps.render(session.connectUrl,target):renderWithCdp(session.connectUrl,target,deps.assertDestination??assertPublicPageDestination,goal));
  }catch{return unavailable;}
  finally{
    if(sessionId)try{
      const released=await send(base+"/"+encodeURIComponent(sessionId),{method:"POST",headers,
        credentials:"omit",redirect:"error",signal:AbortSignal.timeout(3000),body:JSON.stringify({status:"REQUEST_RELEASE"})});
      await released.body?.cancel();
    }catch{/* provider timeout is bounded to 60 seconds; do not start another session */}
  }
}
