// Phase 5A: boundary adapter for OpenAI Responses web_search returned by the
// approved Gateway. Takes an already received result: no transport or retries.
import {projectPublicSearch,type PublicSearchEvidence} from "./public-evidence";

function record(value:unknown):Record<string,unknown>|null{
  return value!==null&&typeof value==="object"&&!Array.isArray(value)
    ?value as Record<string,unknown>:null;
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
  const searched=webCalls.some(item=>record(item?.action)?.type==="search");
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
  return projectPublicSearch({status:"COMPLETED",searchedAt:observedAt,sources});
}
