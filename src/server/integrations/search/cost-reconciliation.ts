import type {JournalEntry} from "../../journal/journal.js";

// Uncertain-cost reconciliation planner for Fase 05 search (pure). The
// accounting module owns the money movement (reserve → receipt → settle);
// this classifier reads journal entries and says, per operation, whether the
// cost is settled, still held as UNCERTAIN with no late evidence yet, or
// resolvable because a valid late receipt exists. It moves no money and
// authorizes nothing — the caller feeds RESOLVABLE operations back through
// recordSearchCost's late-receipt path.

export type SearchCostState=
  |{operationId:string;state:"SETTLED";attemptNo:number}
  |{operationId:string;state:"UNCERTAIN_HELD";attemptNo:number;maxCostMicrousd:number}
  |{operationId:string;state:"RESOLVABLE";attemptNo:number;lateReceiptKey:string};

export function classifySearchCosts(entries:readonly JournalEntry[]):SearchCostState[]{
  const intents=new Map<string,JournalEntry>();
  const receipts=new Map<string,JournalEntry>();
  const lateReceipts=new Map<string,JournalEntry>();
  const key=(e:JournalEntry)=>`${e.operationId}:${e.attemptNo}`;
  for(const entry of entries){
    if(entry.kind==="INTENT")intents.set(key(entry),entry);
    else if(entry.kind==="RECEIPT")receipts.set(key(entry),entry);
    else lateReceipts.set(key(entry),entry);
  }
  const result:SearchCostState[]=[];
  for(const [k,intent] of intents){
    const receipt=receipts.get(k);
    if(receipt?.state==="CONFIRMED"){
      result.push({operationId:intent.operationId,state:"SETTLED",attemptNo:intent.attemptNo});
      continue;
    }
    const late=lateReceipts.get(k);
    if(receipt?.state==="UNCERTAIN"&&late){
      result.push({operationId:intent.operationId,state:"RESOLVABLE",attemptNo:intent.attemptNo,lateReceiptKey:late.eventKey});
      continue;
    }
    if(receipt?.state==="UNCERTAIN"||!receipt){
      result.push({operationId:intent.operationId,state:"UNCERTAIN_HELD",attemptNo:intent.attemptNo,
        maxCostMicrousd:intent.maxCostMicrousd});
    }
  }
  result.sort((a,b)=>a.operationId.localeCompare(b.operationId)||a.attemptNo-b.attemptNo);
  return result;
}
