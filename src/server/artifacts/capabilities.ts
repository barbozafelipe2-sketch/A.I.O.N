import { createHash } from "node:crypto";
import { z } from "zod";
import type { AuthSql } from "../auth/postgres.js";

const hash=z.string().regex(/^[a-f0-9]{64}$/);
const base=z.object({owner:z.string().uuid(),operation:z.string().uuid(),deadline:z.number().int().safe(),
  ceiling:z.number().int().safe().nonnegative()});
export const job= z.discriminatedUnion("kind",[
  base.extend({kind:z.literal("image"),slot:z.string().min(1).max(120),prompt:z.string().trim().min(1).max(8000),
    original:hash.optional()}).strict(),
  base.extend({kind:z.literal("runner"),model:z.string().max(100).regex(/^(?:claude-[a-z0-9.-]*(?:sonnet|opus)[a-z0-9.-]*|gpt-[0-9][a-z0-9.-]*)$/).optional(),objective:z.string().trim().min(1).max(4000),
    repo:z.string().regex(/^[\w.-]+\/[\w.-]+$/),baseSha:z.string().regex(/^[a-f0-9]{40}$/),
    branch:z.string().regex(/^aion\/[a-z0-9-]{1,64}$/),
    files:z.array(z.string().max(240).regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/)).min(1).max(48),
    actions:z.array(z.enum(["edit","check","open-pr"])).min(1).max(3)}).strict(),
  base.extend({kind:z.literal("drive"),folder:z.string().regex(/^[\w-]{1,160}$/),artifactId:z.string().uuid(),sha256:hash}).strict(),
]);
export type Job=z.infer<typeof job>;
export const digest=(data:Uint8Array|string)=>createHash("sha256").update(data).digest("hex");

// Internal capability boundary. No default provider, environment token or
// request-supplied approval. The adapter owns durable settlement and recovery.
export interface Gate {
  authorizeOnce(binding:{owner:string;operation:string;kind:Job["kind"];paramsHash:string;ceiling:number;deadline:number}):Promise<boolean>;
  /** Optional db: when passed, writes on the caller's transaction. */
  reconcile(operation:string,receiptHash:string|null,db?:AuthSql):Promise<void>;
}
export async function runBound<T>(gate:Gate,request:Job,signal:AbortSignal,
  effect:(signal:AbortSignal)=>Promise<{value:T;receiptHash:string}>){
  const {owner,operation,kind,ceiling,deadline}=request;
  const remaining=deadline-Date.now();
  if(remaining<=0||remaining>3600000||signal.aborted)throw Error("DEADLINE_OR_CANCELLED");
  const bound=AbortSignal.any([signal,AbortSignal.timeout(remaining)]);
  if(!await gate.authorizeOnce({owner,operation,kind,paramsHash:digest(JSON.stringify(request)),ceiling,deadline}))
    throw Error("CAPABILITY_DENIED");
  let receipt:string|null=null;
  try{
    bound.throwIfAborted();
    const result=await effect(bound);
    receipt=hash.parse(result.receiptHash);
    bound.throwIfAborted();
    return result.value;
  }finally{
    // A null receipt requires reconciliation, never automatic resubmission.
    await gate.reconcile(operation,receipt);
  }
}
