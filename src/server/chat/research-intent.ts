import {z} from "zod";
import {publicPageTarget} from "../../shared/contracts/public-page.js";

export const researchMode=z.enum(["VERIFY_DETAILS","INSPECT_PAGE"]);
export type ResearchMode=z.infer<typeof researchMode>;
export type BrowserTrigger="PAGE_REQUESTED"|"SEARCH_INSUFFICIENT";

export function chooseResearchPage<T extends {url:string}>(sources:T[],mode:ResearchMode|undefined,
  evidence:{summary:boolean;hasExcerpts:boolean},approvedHosts:string[]):{url:string;trigger:BrowserTrigger}|null{
  if(mode!=="INSPECT_PAGE"&&evidence.hasExcerpts&&evidence.summary)return null;
  const valid=sources.map(s=>publicPageTarget(s.url)).filter((x):x is URL=>x!==null);
  // A site inspection may open one URL from the current public search. For a
  // general answer without a semantic mode only follows an approved host.
  const preferred=valid.find(url=>approvedHosts.includes(url.hostname));
  const target=preferred??(mode?valid[0]:undefined);
  return target?{url:target.href,trigger:mode==="INSPECT_PAGE"?"PAGE_REQUESTED":"SEARCH_INSUFFICIENT"}:null;
}
