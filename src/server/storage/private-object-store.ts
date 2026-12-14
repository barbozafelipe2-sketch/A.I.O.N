import { createHash } from "node:crypto";
import { getStore } from "@netlify/blobs";

export interface ImmutableBlobDriver {
  get(key:string,options:{type:"arrayBuffer";consistency:"strong"}):Promise<ArrayBuffer|null>;
  set(key:string,value:ArrayBuffer,options:{onlyIfNew:true}):Promise<{modified:boolean}>;
  /** Optional: only drivers that can physically delete support orphan cleanup. */
  delete?(key:string):Promise<void>;
}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digest=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
export type ObjectScope={userId:string;objectId:string;partNo:number};
export function privateObjectKey(scope:ObjectScope,sha256:string){
  if(!uuid.test(scope.userId)||!uuid.test(scope.objectId)||!Number.isSafeInteger(scope.partNo)||scope.partNo<1||!(/^[a-f0-9]{64}$/.test(sha256)))throw Error("INVALID_OBJECT_SCOPE");
  return "v1/"+scope.userId.toLowerCase()+"/"+scope.objectId.toLowerCase()+"/"+scope.partNo+"/"+sha256;
}
export class PrivateObjectStore {
  constructor(private readonly driver:ImmutableBlobDriver,private readonly maxPartBytes:number){
    if(!Number.isSafeInteger(maxPartBytes)||maxPartBytes<1)throw Error("OBJECT_PART_LIMIT_REQUIRED");
  }
  async put(scope:ObjectScope,bytes:Uint8Array){
    if(bytes.byteLength<1||bytes.byteLength>this.maxPartBytes)throw Error("OBJECT_PART_LIMIT");
    const copy=Uint8Array.from(bytes),sha256=digest(copy),ref=privateObjectKey(scope,sha256);
    await this.driver.set(ref,copy.buffer,{onlyIfNew:true});
    const confirmed=await this.read(scope,sha256);
    if(!confirmed||confirmed.byteLength!==copy.byteLength)throw Error("OBJECT_NOT_CONFIRMED");
    return {ref,sha256,bytes:copy.byteLength};
  }
  async read(scope:ObjectScope,sha256:string){
    const value=await this.driver.get(privateObjectKey(scope,sha256),{type:"arrayBuffer",consistency:"strong"});
    if(value===null)return null;
    const bytes=new Uint8Array(value);
    if(bytes.byteLength>this.maxPartBytes||digest(bytes)!==sha256)throw Error("OBJECT_INTEGRITY");
    return bytes;
  }
  /** Physically delete one part and confirm it is gone. Used only by the
   * orphan cleanup, never by the upload path (parts are immutable there). */
  async remove(scope:ObjectScope,sha256:string){
    if(!this.driver.delete)throw Error("OBJECT_DELETE_UNSUPPORTED");
    const key=privateObjectKey(scope,sha256);
    await this.driver.delete(key);
    const confirmed=await this.driver.get(key,{type:"arrayBuffer",consistency:"strong"});
    if(confirmed!==null)throw Error("OBJECT_DELETE_UNCONFIRMED");
    return {ref:key};
  }
}
/** Candidate provider wiring, not used by hosted routes until homologation. */
export function netlifyPrivateObjects(maxPartBytes:number){
  const store=getStore({name:"aion-private-objects-v1",consistency:"strong"});
  return new PrivateObjectStore(store,maxPartBytes);
}
