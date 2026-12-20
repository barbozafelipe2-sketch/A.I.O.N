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
