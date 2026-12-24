// Runtime policy for a fresh, owner-requested public browser. The browser's
// observed top-frame redirect chain, not model input, may change the path.
// Resources are separate from navigation; public CDN assets can render a site
// without admitting unrelated pages, form writes, private networks or sockets.
import {assertPublicSearchQuery} from "../../../shared/contracts/public-search-tool.js";
import {publicPageTarget} from "../../../shared/contracts/public-page.js";

const assetTypes=new Set(["Script","Stylesheet","Font","Image"]);
const pageTypes=new Set(["Script","Stylesheet","Font","Image","XHR","Fetch","Media","Manifest","TextTrack"]);
const redirectLimit=4,requestLimit=64,hostLimit=12;
export type PausedRequest={requestId:string;frameId:string;resourceType:string;redirectedRequestId?:string;
  request:{url:string;method:string;headers?:Record<string,string>}};

export function canonicalNavigationHosts(target:URL){
  const host=target.hostname;
  // A single conventional www/apex hop is allowed; never infer a registrable
  // domain from an arbitrary suffix or authorize all its other subdomains.
  const other=host.startsWith("www.")?host.slice(4):host.split(".").length===2?"www."+host:null;
  return other&&publicPageTarget("https://"+other+"/")?[host,other]:[host];
}

function resourceTarget(raw:string){
  if(raw.length>4096||raw.includes("\\")||/[\u0000-\u0020\u007f]/.test(raw))return null;
  try{
    const url=new URL(raw);
    if(url.protocol!=="https:"||url.port||url.username||url.password||url.hash||
       !publicPageTarget(url.origin+"/"))return null;
    return url;
  }catch{return null;}
}

export function createNavigationPolicy(target:URL,topFrame:string,assertDestination:(url:URL)=>Promise<unknown>){
  const hosts=new Set(canonicalNavigationHosts(target));
  // Initial origin is already validated before creating the session. DNS
  // checks for additional hosts are cached within this one bounded session.
  const checks=new Map<string,Promise<boolean>>([[target.hostname,Promise.resolve(true)]]);
  let requests=0,redirects=0,blockedTop=false;
  let admittedDocument:{id:string;url:URL}|null=null,observedUrl:string|null=null,followTarget:URL|null=null,followed=0,searchFollowUsed=false;
  const admittedUrls=new Set<string>();
  const verify=async(url:URL)=>{
    let check=checks.get(url.hostname);
    if(!check){
      if(checks.size>=hostLimit)return false;
      check=assertDestination(new URL(url.origin+"/")).then(()=>true,()=>false);
      checks.set(url.hostname,check);
    }
    return check;
  };
  async function admit(paused:PausedRequest){
    const isTopDoc=paused.resourceType==="Document"&&paused.frameId===topFrame;
    const fail=()=>{if(isTopDoc)blockedTop=true;return false;};
    if(++requests>requestLimit||paused.request.method!=="GET"||paused.frameId!==topFrame)return fail();
    if(isTopDoc){
      const exactFollow=followTarget?.href===paused.request.url&&!paused.redirectedRequestId;
      const url=exactFollow?followTarget:publicPageTarget(paused.request.url);
      if(!url||!hosts.has(url.hostname))return fail();
      if(!admittedDocument){
        if(paused.redirectedRequestId||url.href!==target.href)return fail();
      }else if(!paused.redirectedRequestId&&followTarget?.href===url.href&&followed<2){
        followed++;followTarget=null;
      }else if(paused.redirectedRequestId!==admittedDocument.id||++redirects>redirectLimit)return fail();
      if(!await verify(url))return fail();
      admittedDocument={id:paused.requestId,url};
      observedUrl=url.href;admittedUrls.add(url.href);
      return true;
    }
    const url=resourceTarget(paused.request.url);
    if(!url||!admittedDocument)return false;
    const sameOrigin=url.origin===admittedDocument.url.origin;
    if(!(sameOrigin?pageTypes:assetTypes).has(paused.resourceType))return false;
    return verify(url);
  }
  // Only the fixed renderer, after an actual visible link observation, may
  // authorize one secondary in-site directory document and optionally one
  // public GET search. It cannot authorize
  // cross-origin navigation, an arbitrary model URL, or another worker.
  function permitObservedLink(raw:string){
    const url=publicPageTarget(raw);
    if(!admittedDocument||blockedTop||followed>0||followTarget||!url||url.origin!==admittedDocument.url.origin||
      admittedUrls.has(url.href))return false;
    followTarget=url;return true;
  }
  function permitObservedSearch(raw:string,action:string,field:string){
    if(!admittedDocument||blockedTop||searchFollowUsed||followed>=2||followTarget)return false;
    const base=publicPageTarget(action);
    if(!base||base.origin!==admittedDocument.url.origin||base.search)return false;
    let url:URL;try{url=new URL(raw);}catch{return false;}
    const pairs=[...url.searchParams];
    if(url.origin!==base.origin||url.pathname!==base.pathname||url.username||url.password||url.hash||pairs.length!==1||
       pairs[0]?.[0]!==field||!pairs[0]?.[1]||!assertPublicSearchQuery(pairs[0][1]).ok||url.href.length>2048||
       !/^(?:q|query|search|searchterm|keyword|zip|zipcode|postal|postalcode|city|location|citystatezip|cityorzip)$/i.test(field))return false;
    searchFollowUsed=true;followTarget=url;return true;
  }
  function withinDocument(raw:string){
    const url=raw===admittedDocument?.url.href?admittedDocument.url:publicPageTarget(raw);
    if(!admittedDocument||!url||url.origin!==admittedDocument.url.origin){blockedTop=true;return false;}
    // Same-origin history changes do not authorize another HTTP document;
    // the observed URL is evidence only, still bound to the admitted page.
    observedUrl=url.href;admittedUrls.add(url.href);return true;
  }
  return {admit,permitObservedLink,permitObservedSearch,withinDocument,networkDocumentUrl:()=>admittedDocument?.url.href??null,finalUrl:()=>observedUrl,wasAdmitted:(url:string)=>admittedUrls.has(url),blocked:()=>blockedTop,
    // The session is public and fresh, but do not send authorization, cookies
    // or referrer data to a CDN or carry any supplied credential in a request.
    headers:(headers:Record<string,string>={})=>Object.entries(headers)
      .filter(([name])=>!["cookie","authorization","proxy-authorization","referer"].includes(name.toLowerCase()))
      .map(([name,value])=>({name,value}))};
}
