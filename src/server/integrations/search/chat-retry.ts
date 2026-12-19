import {assertPublicSearchQuery} from "../../../shared/contracts/public-search-tool.js";

// A second provider call stays inside one approved read. Never use model output,
// private context or snippets from another site to construct the new query.
export function retryQuery(row:{status:string;failureCode?:string;amount:string|null}|undefined,
  original:string,first:string,expiresAt:number,limit:number,estimate:(query:string)=>number){
  if(row?.status!=="FAILED"||row.failureCode!=="NO_RESULTS"||row.amount===null||
    !/^\d+$/.test(row.amount)||expiresAt<=Date.now())return null;
  const candidate=assertPublicSearchQuery(original+" fontes oficiais");
  const query=candidate.ok?candidate.query:original;
  if(query===first||!assertPublicSearchQuery(query).ok)return null;
  const total=Number(row.amount)+estimate(query);
  return Number.isSafeInteger(total)&&total<=limit?query:null;
}
