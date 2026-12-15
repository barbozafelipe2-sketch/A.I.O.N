import {z} from "zod";

const units=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const evidence=z.object({
  kind:z.literal("BRAIN_REPORTED_USAGE_V1"),
  resultHash:z.string().regex(/^[0-9a-f]{64}$/),
  input:units.nullable(),
  output:units.nullable(),
}).strict();

/** Totals reported by the adapter, not a tokenizer estimate or evidence of billed price. */
export function writeBrainUsageEvidence(usage:{input?:number|undefined;output?:number|undefined}|undefined,resultHash:string){
  if(usage?.input===undefined&&usage?.output===undefined)return null;
  return JSON.stringify(evidence.parse({kind:"BRAIN_REPORTED_USAGE_V1",resultHash,
    input:usage?.input??null,output:usage?.output??null}));
}

export function readBrainUsageEvidence(value:unknown){
  if(typeof value!=="string"||value.length>512)return null;
  try{
    const result=evidence.safeParse(JSON.parse(value));
    return result.success?result.data:null;
  }catch{return null;}
}
