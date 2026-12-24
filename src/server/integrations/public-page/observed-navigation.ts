// Evidence from a fixed browser observation, not instructions from the site.
import {publicSearchLocality} from "../../chat/research-intent.js";
import {assertPublicSearchQuery} from "../../../shared/contracts/public-search-tool.js";
import {publicPageTarget} from "../../../shared/contracts/public-page.js";

export type PublicBrowserGoal={kind:"LOCATE_PLACES";query:string;locality?:string};
export type ObservedLink={url:string;label:string};
export type ObservedField={label:string;name:string;type:string};
export type ObservedSearchForm={action:string;method:string;field:ObservedField;controlCount:number};
const informativePath=/\/(?:[a-z0-9-]*?(?:locations?|offices?|agents?|directory|locator|branches?|search|finder|find-an-agent|find-a-location))(?:\/|$)/i;
const clean=(s:string,n:number)=>s.replace(/[\u0000-\u001f\u007f]/g," ").trim().slice(0,n);
const action=/\b(?:login|log[ -]?in|log[ -]?out|sign[ -]?(?:in|out|up)|register|apply|buy|checkout|pay|book|purchase|delete|remove|unsubscribe|subscribe|admin|billing|payment|entrar|cadastro|agendar|comprar|pagamento|excluir|cancelar|registrar)\b/i;
const directory=/\b(?:find an? (?:agent|office|branch|store|location)|(?:agent|office|branch|store|location) locator|(?:our|all) (?:locations|offices|agents|branches)|locations|offices|agent directory|directory|localizador|encontre (?:um|uma)|filiais|unidades|ag[eê]ncias|sucursales|ubicaciones|encuentra (?:un|una))\b/iu;

export function inspectObservedLinks(raw:ObservedLink[],current:URL){
  const seen=new Set<string>(),out:ObservedLink[]=[];
  for(const link of raw.slice(0,48)){
    const url=publicPageTarget(link.url),label=clean(link.label,100);
    if(!url||!label||url.origin!==current.origin||url.href===current.href||seen.has(url.href))continue;
    let path:string;try{path=decodeURI(url.pathname);}catch{continue;}
    if(action.test(label+" "+path.replace(/[-_/]+/g," ")))continue;
    seen.add(url.href);out.push({url:url.href,label});
    if(out.length>=12)break;
  }
  return out;
}
function hasLocalDetails(excerpt:string){
  return /(?:\b\d{1,6}\s+[\p{L} .'-]{2,40}\s(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way)\b|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b)/iu.test(excerpt);
}
export function chooseObservedLocalLink(links:ObservedLink[],current:URL,excerpt:string){
  // The selected model chose LOCATE_PLACES for the current public request.
  // When listings are already visible, another navigation wastes the session.
  if(hasLocalDetails(excerpt))return null;
  return inspectObservedLinks(links,current).find(link=>directory.test(link.label)&&informativePath.test(new URL(link.url).pathname))??null;
}
export function inspectObservedFields(raw:ObservedField[]){
  const seen=new Set<string>(),safe:ObservedField[]=[];
  for(const item of raw.slice(0,24)){
    const type=item.type.toLowerCase(),name=clean(item.name,80),label=clean(item.label,100);
    if(!["text","search","email","tel","url","number","date","textarea","select-one"].includes(type)||!label||!name||
      /password|senha|passcode|pin\b|otp|token|secret|api.?key|card.?number|cvv|cvc|ssn|social.?security|cpf|routing.?number|account.?number/i.test(name+" "+label)||
      seen.has(name))continue;
    seen.add(name);safe.push({name,label,type});
    if(safe.length>=6)break;
  }
  return safe;
}

// A single observed, unambiguous public GET search is a read, not a
// registration/contact/payment or arbitrary form submission. Reuse only the
// already authorized public query (or one ZIP explicitly present in it).
export function choosePublicDirectorySearch(forms:ObservedSearchForm[],current:URL,goal:PublicBrowserGoal,excerpt=""){
  if(goal.kind!=="LOCATE_PLACES"||hasLocalDetails(excerpt))return null;
  const safe=assertPublicSearchQuery(goal.query);
  if(!safe.ok)return null;
  for(const candidate of forms.slice(0,8)){
    const actionUrl=publicPageTarget(candidate.action),f=candidate.field;
    if(candidate.method.toLowerCase()!=="get"||candidate.controlCount!==1||!actionUrl||actionUrl.origin!==current.origin||actionUrl.search||
      !informativePath.test(actionUrl.pathname)||action.test(actionUrl.pathname.replace(/[-_/]+/g," "))||
      !["text","search"].includes(f.type)||!inspectObservedFields([f]).length)continue;
    let value:string;
    if(/^(?:zip|zipcode|postal|postalcode)$/i.test(f.name)&&/zip|postal/i.test(f.label)){
      const zips=[...safe.query.matchAll(/\b\d{5}\b/g)].map(x=>x[0]!);
      if(new Set(zips).size!==1)continue;
      value=zips[0]!;
    }else if(/^(?:city|location|citystatezip|cityorzip)$/i.test(f.name)&&/city|location|cidade|ciudad|local/i.test(f.label)){
      const locality=publicSearchLocality(safe.query,goal.locality);
      if(!locality)continue;
      value=locality;
    }else if(/^(?:q|query|search|searchterm|keyword)$/i.test(f.name)&&
      /search|find|lookup|buscar|busca|pesquis/i.test(f.label))value=safe.query;
    else continue;
    const url=new URL(actionUrl);url.searchParams.set(f.name,value);
    return {url:url.href,action:actionUrl.href,field:f.name};
  }
  return null;
}
