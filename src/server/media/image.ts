import { job,digest,runBound,type Gate } from "../artifacts/capabilities.js";
import { fileLimit } from "../files/codec.js";

export interface ImageSlot extends Gate {
  approvedSlot:string;
  readOriginal(owner:string,hash:string):Promise<Uint8Array>;
  generate(prompt:string,original:Uint8Array|undefined,operation:string,signal:AbortSignal):Promise<Uint8Array>;
  estimatedCostMicrousd?(operation:string):number|undefined;
  decodeAndSanitize(data:Uint8Array,limits:{maxPixels:number;maxBytes:number}):Promise<Uint8Array>;
}
export async function renderImage(input:unknown,slot:ImageSlot|null,signal:AbortSignal){
  const req=job.parse(input);
  if(req.kind!=="image"||!slot||req.slot!==slot.approvedSlot)throw Error("IMAGE_DISABLED");
  const original=req.original?await slot.readOriginal(req.owner,req.original):undefined;
  if(req.original&&(!original||original.length>fileLimit||digest(original)!==req.original))throw Error("IMAGE_SOURCE");
  const clean=async(bytes:Uint8Array)=>{
    if(!bytes.length||bytes.length>fileLimit)throw Error("IMAGE_LIMIT");
    const safe=await slot.decodeAndSanitize(bytes,{maxPixels:16000000,maxBytes:fileLimit});
    if(!safe.length||safe.length>fileLimit)throw Error("IMAGE_LIMIT");
    return safe;
  };
  const source=original?await clean(original):undefined;
  return runBound(slot,req,signal,async stop=>{
    const value=await clean(await slot.generate(req.prompt,source,req.operation,stop));
    return {value,receiptHash:digest(value)};
  });
}
