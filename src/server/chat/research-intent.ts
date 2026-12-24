import {z} from "zod";
import {assertPublicSearchQuery} from "../../shared/contracts/public-search-tool.js";
import {publicPageTarget} from "../../shared/contracts/public-page.js";

export const researchMode=z.enum(["VERIFY_DETAILS","INSPECT_PAGE","LOCATE_PLACES"]);
export type ResearchMode=z.infer<typeof researchMode>;
export type BrowserTrigger="PAGE_REQUESTED"|"SEARCH_INSUFFICIENT";
// Locality is an actual substring of the already authorized current public
// search query, never GPS, personal memory, a model guess, or an attachment.
export function publicSearchLocality(query:string,raw:unknown){
  if(typeof raw!=="string"||raw.length>80)return null;
  const check=assertPublicSearchQuery(raw,80);
  if(!check.ok)return null;
  const normalize=(s:string)=>s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();
  const whole=normalize(query),part=normalize(check.query);
  return part&&(" "+whole+" ").includes(" "+part+" ")?check.query:null;
}


// A specific Maps launch link is a final user-facing option only, not
// a search service, scraped listing, or server-side claim of a visited page.
export function localSearchLink(query:string){
  const safe=assertPublicSearchQuery(query);
  if(!safe.ok)return null;
  const target=new URL("https://www.google.com/maps/search/");
  target.searchParams.set("api","1");target.searchParams.set("query",safe.query);
  return publicPageTarget(target.href)?.href??null;
}

export function chooseResearchPage<T extends {url:string}>(sources:T[],mode:ResearchMode|undefined,
  evidence:{summary:boolean;hasExcerpts:boolean},approvedHosts:string[]):{url:string;trigger:BrowserTrigger}|null{
  if(mode!=="INSPECT_PAGE"&&mode!=="LOCATE_PLACES"&&evidence.hasExcerpts&&evidence.summary)return null;
  const valid=sources.map(s=>publicPageTarget(s.url)).filter((x):x is URL=>x!==null);
  // A site inspection may open one URL from the current public search. For a
  // general answer without a semantic mode only follows an approved host.
  const preferred=valid.find(url=>approvedHosts.includes(url.hostname));
  const target=preferred??(mode?valid[0]:undefined);
  // Provider-returned URLs are the only eligible targets. A local search
  // mode can navigate an actual candidate even if the Gateway did not cite it.
  // A missing source list cannot authorize an arbitrary guessed site.
  return target?{url:target.href,trigger:mode==="INSPECT_PAGE"?"PAGE_REQUESTED":"SEARCH_INSUFFICIENT"}:null;
}

// Provider-returned public URLs are candidates, not facts. Prefer distinct
// sources, then other pages from the same host; never invent a search result.
export function chooseResearchPages<T extends {url:string}>(sources:T[],mode:ResearchMode|undefined,
  evidence:{summary:boolean;hasExcerpts:boolean},approvedHosts:string[]):string[]{
  const first=chooseResearchPage(sources,mode,evidence,approvedHosts);
  if(!first||mode==="INSPECT_PAGE")return first?[first.url]:[];
  const candidates=[first.url,...sources.map(s=>publicPageTarget(s.url)?.href).filter((x):x is string=>!!x)];
  const unique=[...new Set(candidates)],selected:string[]=[],hosts=new Set<string>();
  for(const url of unique){
    const host=new URL(url).hostname;
    if(hosts.has(host))continue;
    selected.push(url);hosts.add(host);
    if(selected.length===5)return selected;
  }
  for(const url of unique){
    if(selected.includes(url))continue;
    if(selected.filter(x=>new URL(x).hostname===new URL(url).hostname).length>=2)continue;
    selected.push(url);if(selected.length===5)break;
  }
  return selected;
}
