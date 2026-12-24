import type {InvestigationReceipt} from "../chat/investigation-memory.js";
/** The chat reserves one remaining decision for a final response. Long
 * document chunking and durable missions retain their own independent limits. */
export function chatDecisionLimit(raw:unknown=6){
  const value=typeof raw==="string"&&/^\d+$/.test(raw)?Number(raw):raw;
  return typeof value==="number"&&Number.isInteger(value)&&value>=2&&value<=6?value:6;
}
export function canContinueChatDecision(planVersion:number,limit:number=6){
  return Number.isInteger(planVersion)&&planVersion>=1&&planVersion<chatDecisionLimit(limit);
}

/** Two consecutive explicit unavailable results force synthesis of what is
 * known. No heuristic guesses about a model's prose or external side effect. */
export function chatNoProgressLimit(receipts:readonly {text:string}[]){
  let failures=0;
  for(const receipt of receipts){
    let unavailable=false;
    try{
      const data=JSON.parse(receipt.text) as {status?:string;action?:string;result?:{status?:string};error?:string};
      unavailable=data.status==="SKILL_RESULT_UNAVAILABLE"||data.action==="web.publicSearch"&&(data.result?.status!=="SOURCES_AVAILABLE"||!!data.error);
    }catch{/* malformed receipts are rejected by the reader */}
    failures=unavailable?failures+1:0;
  }
  return failures>=2;
}


// Investigation continues on the same durable queue, with a separate
// technical checkpoint bound. Ordinary chat retains its six-decision limit.
export const investigationDecisionLimit=120;
export function canContinueInvestigationDecision(planVersion:number){
  return Number.isInteger(planVersion)&&planVersion>=1&&planVersion<investigationDecisionLimit;
}
export function investigationNoProgress(receipts:readonly InvestigationReceipt[]){
  const relevant=receipts.slice(-4);
  if(relevant.length<4)return false;
  return relevant.every(r=>{
    if(r.kind==="memory")return true; // Model notes alone are not progress.
    const value=r.value as {status?:string;action?:string;files?:unknown[];file?:{status?:string};reviewed?:unknown[];entries?:unknown[]};
    if(!value||!["OK","READ","AVAILABLE"].includes(value.status??""))return true;
    if(r.kind==="github"){
      if(value.action==="tree"||value.action==="files")return !value.files?.length;
      if(value.action==="file")return value.file?.status!=="READ";
      if(value.action==="grep"||value.action==="search")return !value.reviewed?.length;
    }
    if(r.kind==="skill"&&Array.isArray(value.entries))return value.entries.length===0;
    return false;
  });
}
