import {createHash} from "node:crypto";
import {getStore} from "@netlify/blobs";
import {z} from "zod";
import {journalEventKey,validLateReceipt,verifyEntryHash,type DurableJournal,type JournalEntry,type JournalIntentInput,type LateReceiptInput} from "./journal.js";

type Driver={
  get(key:string,options:{type:"text";consistency:"strong"}):Promise<string|null>;
  set(key:string,value:string,options:{onlyIfNew:true}):Promise<{modified:boolean}>;
  list():Promise<{blobs:{key:string}[]}>;
};
const metadata=z.record(z.string(),z.union([z.string().max(256),z.number().finite(),z.boolean()]));
const schema=z.object({eventKey:z.string(),kind:z.enum(["INTENT","RECEIPT","LATE_RECEIPT"]),operationId:z.string().uuid(),
  attemptNo:z.number().int().min(1).max(4),hash:z.string().regex(/^[a-f0-9]{64}$/),
  maxCostMicrousd:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  state:z.enum(["RECORDED","CONFIRMED","UNCERTAIN"]),recordedAt:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),metadata}).strict();
function normalized(meta:Record<string,string|number|boolean>={}){
  const parsed=metadata.parse(meta);
  // Journal metadata is evidence only. Refuse credential/content-shaped keys.
  for(const k of Object.keys(parsed))if(/secret|token|password|authorization|cookie|prompt|text|url|api.?key/i.test(k))throw Error("UNSAFE_JOURNAL_METADATA");
  return Object.fromEntries(Object.entries(parsed).sort(([a],[b])=>a.localeCompare(b)));
}
function makeEntry(kind:JournalEntry["kind"],input:JournalIntentInput,state:JournalEntry["state"]):JournalEntry{
  const base={eventKey:journalEventKey(kind,input.operationId,input.attemptNo),kind,operationId:input.operationId,
    attemptNo:input.attemptNo,maxCostMicrousd:input.maxCostMicrousd,state,recordedAt:input.recordedAt,metadata:normalized(input.metadata)};
  return schema.parse({...base,hash:createHash("sha256").update(JSON.stringify(base)).digest("hex")});
}
const blobKey=(eventKey:string)=>"v1/"+createHash("sha256").update(eventKey).digest("hex");
export class BlobJournal implements DurableJournal{
  constructor(private readonly driver:Driver){}
  private async read(key:string){
    const raw=await this.driver.get(key,{type:"text",consistency:"strong"});
    if(raw===null)return null;
    const entry=schema.parse(JSON.parse(raw));
    if(!verifyEntryHash(entry)||blobKey(entry.eventKey)!==key||entry.eventKey!==journalEventKey(entry.kind,entry.operationId,entry.attemptNo))throw Error("JOURNAL_INTEGRITY");
    return entry;
  }
  private async put(entry:JournalEntry){
    const key=blobKey(entry.eventKey);
    await this.driver.set(key,JSON.stringify(entry),{onlyIfNew:true});
    const found=await this.read(key);
    if(!found||found.state!==entry.state||found.maxCostMicrousd!==entry.maxCostMicrousd||
      JSON.stringify(found.metadata)!==JSON.stringify(entry.metadata))throw Error("JOURNAL_CONFLICT");
    return found;
  }
  appendIntent(input:JournalIntentInput){return this.put(makeEntry("INTENT",input,"RECORDED"));}
  getIntent(operationId:string,attemptNo:number){return this.read(blobKey(journalEventKey("INTENT",operationId,attemptNo)));}
  getReceipt(operationId:string,attemptNo:number){return this.read(blobKey(journalEventKey("RECEIPT",operationId,attemptNo)));}
  async appendReceipt(input:{operationId:string;attemptNo:number;state:"CONFIRMED"|"UNCERTAIN";metadata?:Record<string,string|number|boolean>;recordedAt:number}){
    const intent=await this.getIntent(input.operationId,input.attemptNo);
    if(!intent)throw Error("JOURNAL_INTENT_REQUIRED");
    return this.put(makeEntry("RECEIPT",{...input,maxCostMicrousd:intent.maxCostMicrousd},input.state));
  }
  getLateReceipt(operationId:string,attemptNo:number){return this.read(blobKey(journalEventKey("LATE_RECEIPT",operationId,attemptNo)));}
  async appendLateReceipt(input:LateReceiptInput){
    const {operationId,attemptNo,recordedAt,reservationId,pricingVersion,actualMicrousd,accuracy,resultHash}=input;
    const [intent,uncertain]=await Promise.all([this.getIntent(operationId,attemptNo),this.getReceipt(operationId,attemptNo)]);
    if(!intent||!uncertain)throw Error("LATE_RECEIPT_REFERENCE_REQUIRED");
    const entry=makeEntry("LATE_RECEIPT",{operationId,attemptNo,recordedAt,maxCostMicrousd:intent.maxCostMicrousd,
      metadata:{reservationId,pricingVersion,actualMicrousd,accuracy,resultHash,intentHash:intent.hash,uncertainReceiptHash:uncertain.hash}},"CONFIRMED");
    if(!validLateReceipt(entry,uncertain,intent))throw Error("LATE_RECEIPT_EVIDENCE_INVALID");
    return this.put(entry);
  }
  async listSince(sinceMs:number){
    const result:JournalEntry[]=[];
    const {blobs}=await this.driver.list();
    for(const blob of blobs){
      const entry=await this.read(blob.key);
      if(!entry)throw Error("JOURNAL_ENTRY_MISSING");
      if(entry.recordedAt>=sinceMs)result.push(entry);
    }
    return result.sort((a,b)=>a.recordedAt-b.recordedAt||a.eventKey.localeCompare(b.eventKey));
  }
}
export function netlifyIndependentJournal(){return new BlobJournal(getStore({name:"aion-operation-journal-v1",consistency:"strong"}));}
