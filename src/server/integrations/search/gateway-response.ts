// Phase 5A: boundary adapter for OpenAI Responses web_search returned by the
// approved Gateway. Takes an already received result: no transport or retries.
import {projectPublicSearch,type PublicSearchEvidence} from "./public-evidence.js";
import {buildCitedSynthesis,type CitedSynthesis} from "./synthesis.js";
import {compareClaimExcerpts,type ClaimReview} from "./claim-evidence.js";

function record(value:unknown):Record<string,unknown>|null{
  return value!==null&&typeof value==="object"&&!Array.isArray(value)
    ?value as Record<string,unknown>:null;
}

// A successful HTTP response or a model's citation is not proof of a web call.
export function completedPublicSearch(body:unknown):boolean{
  const result=record(body);
  if(result?.status!=="completed"||!Array.isArray(result.output)||result.output.length>64)return false;
  const calls=result.output.map(record).filter(item=>item?.type==="web_search_call");
  return calls.length>0&&calls.every(item=>item?.status==="completed")&&calls.some(item=>record(item?.action)?.type==="search");
}

// observedAt is supplied by the AION caller after receipt, never extracted from
// the model's answer or from a provider-supplied publication date.
export function projectGatewaySearchResponse(
  receipt:{httpStatus:number;body:unknown;observedAt:string}|{timedOut:true},
):PublicSearchEvidence{
  if("timedOut" in receipt)return projectPublicSearch({status:"TIMEOUT"});
  const {httpStatus,observedAt}=receipt;
  if(httpStatus===401||httpStatus===403)return projectPublicSearch({status:"PERMISSION_DENIED"});
  if(httpStatus===429)return projectPublicSearch({status:"RATE_LIMIT"});
  if(httpStatus===408||httpStatus===504)return projectPublicSearch({status:"TIMEOUT"});
  if(httpStatus!==200)return projectPublicSearch({status:"UNAVAILABLE"});

  const result=record(receipt.body);
  if(result?.status!=="completed"||!Array.isArray(result.output)||result.output.length>64){
    return projectPublicSearch({status:"UNAVAILABLE"});
  }
  const output=result.output.map(record);
  const webCalls=output.filter(item=>item?.type==="web_search_call");
  if(webCalls.some(item=>item?.status!=="completed")){
    return projectPublicSearch({status:"UNAVAILABLE"});
  }
  const searched=completedPublicSearch(receipt.body);
  const sources:unknown[]=[];
  if(searched){
    for(const item of output){
      if(sources.length>=32)break;
      if(item?.type!=="message"||item.role!=="assistant"||item.status!=="completed"||!Array.isArray(item.content))continue;
      for(const rawPart of item.content.slice(0,16)){
        if(sources.length>=32)break;
        const part=record(rawPart);
        if(part?.type!=="output_text"||typeof part.text!=="string"||!part.text.trim()||!Array.isArray(part.annotations))continue;
        for(const rawAnnotation of part.annotations.slice(0,32)){
          const annotation=record(rawAnnotation);
          if(annotation?.type!=="url_citation")continue;
          // The annotation has no verified publication date. Discard all
          // other annotation fields and never return model text/instructions.
          sources.push({url:annotation.url,title:annotation.title});
          if(sources.length>=32)break;
        }
      }
    }
  }
  // Provider-retrieved URLs are discovery candidates, not claim citations.
  // Keep cited sources first, add bounded actual search sources from the
  // documented Responses include, and leave all verification to the reader.
  if(searched)for(const item of webCalls){
    if(sources.length>=32)break;
    const action=record(item?.action);
    if(action?.type!=="search"||!Array.isArray(action.sources))continue;
    for(const rawSource of action.sources.slice(0,32)){
      if(sources.length>=32)break;
      const source=record(rawSource);
      if(source?.type!=="url"||typeof source.url!=="string")continue;
      let title:string;
      try{title=new URL(source.url).hostname;}catch{continue;}
      sources.push({url:source.url,title,discoveryOnly:true});
    }
  }
  return projectPublicSearch({status:"COMPLETED",searchedAt:observedAt,sources});
}


/** The already-paid search answer is returned only when every output-text
 * part carries citations belonging to the sanitized evidence. This validates
 * link membership, not the truth of individual factual claims. */
export function projectGatewaySynthesis(body:unknown,evidence:PublicSearchEvidence):CitedSynthesis{
  const unavailable={status:"UNCITED",unknownUrls:[]} as const;
  if(evidence.status!=="SOURCES_AVAILABLE")return {status:"NO_SOURCES"};
  const result=record(body);
  if(result?.status!=="completed"||!Array.isArray(result.output)||result.output.length>64)return {...unavailable,unknownUrls:[]};
  const parts:string[]=[],citations:{url:string}[]=[],claims:ClaimReview[]=[];
  const excerpts=new Map<string,string[]>();
  const approvedUrls=new Set(evidence.sources.map(x=>x.url));
  for(const raw of result.output){
    const call=record(raw);
    if(call?.type!=="web_search_call"||call.status!=="completed"||!Array.isArray(call.results))continue;
    for(const rawResult of call.results.slice(0,16)){
      const hit=record(rawResult);
      if(hit?.type!=="text"||typeof hit.snippet!=="string"||hit.snippet.length>1600)continue;
      const normalized=projectPublicSearch({status:"COMPLETED",searchedAt:evidence.searchedAt,sources:[{url:hit.url,title:"Source"}]});
      if(normalized.status!=="SOURCES_AVAILABLE")continue;
      const url=normalized.sources[0]!.url, bucket=excerpts.get(url)??[];
      if(approvedUrls.has(url)&&bucket.length<4){bucket.push(hit.snippet);excerpts.set(url,bucket);}
    }
  }
  let size=0;
  for(const raw of result.output){
    const item=record(raw);
    if(item?.type!=="message"||item.role!=="assistant")continue;
    if(item.status!=="completed"||!Array.isArray(item.content)||item.content.length>16)return {...unavailable,unknownUrls:[]};
    for(const partRaw of item.content){
      const part=record(partRaw);
      if(part?.type!=="output_text"||typeof part.text!=="string"||!part.text.trim()||!Array.isArray(part.annotations)||part.annotations.length>32)
        return {...unavailable,unknownUrls:[]};
      const partCitations:{url:string}[]=[];
      const positions:{url:string;start:number;end:number}[]=[];
      for(const rawAnnotation of part.annotations){
        const annotation=record(rawAnnotation);
        if(annotation?.type!=="url_citation"||typeof annotation.url!=="string")continue;
        const normalized=projectPublicSearch({status:"COMPLETED",searchedAt:evidence.searchedAt,sources:[{url:annotation.url,title:annotation.title}]});
        if(normalized.status!=="SOURCES_AVAILABLE")return {...unavailable,unknownUrls:[]};
        const url=normalized.sources[0]!.url;
        partCitations.push({url});
        const start=annotation.start_index,end=annotation.end_index;
        if(typeof start==="number"&&typeof end==="number"&&Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start>=0&&end>start&&end<=part.text.length){
          positions.push({url,start,end});
        }
      }
      if(!partCitations.length||citations.length+partCitations.length>64)return {...unavailable,unknownUrls:[]};
      size+=part.text.length+1;
      if(size>16384)return {...unavailable,unknownUrls:[]};
      parts.push(part.text);citations.push(...partCitations);
      claims.push(...compareClaimExcerpts(part.text,positions,excerpts).slice(0,24-claims.length));
    }
  }
  if(!parts.length)return {...unavailable,unknownUrls:[]};
  const synthesis=buildCitedSynthesis(evidence,{text:parts.join("\n"),citations,claims});
  return synthesis.status==="CITED"?synthesis:{status:"UNCITED",unknownUrls:[]};
}
