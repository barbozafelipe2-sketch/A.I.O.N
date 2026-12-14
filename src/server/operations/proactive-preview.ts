import { z } from "zod";

const unsigned=z.number().int().nonnegative().safe();
const key=z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
const minute=z.number().int().min(0).max(1439);
const schema=z.object({
  ownerId:key,
  nowMs:unsigned,
  localMinute:minute,
  dispatchEnabled:z.boolean(),
  quietHours:z.object({startMinute:minute,endMinute:minute}).strict().nullable(),
  alertKey:key,
  scope:z.enum(["IN_APP"]).default("IN_APP"),
  minimumRelevance:z.number().finite().min(0).max(1),
  relevance:z.number().finite().min(0).max(1),
  verifiedGrant:z.object({ownerId:key,alertKey:key,scope:z.literal("IN_APP"),expiresAtMs:unsigned}).strict().nullable(),
  alreadyRecorded:z.boolean(),
  budget:z.object({limitMicrousd:unsigned,reservedMicrousd:unsigned,spentMicrousd:unsigned,quoteMicrousd:unsigned}).strict(),
}).strict();

/** Read-only preview: runtime must read owner grants from trusted storage,
 * repeat all checks in its durable admission transaction, and not treat
 * PREPARED as a reservation, a send permit or dispatch authorization. */
export function reviewProactivePreview(value: unknown) {
  const parsed=schema.safeParse(value);
  const block=(reason:string)=>({status:"BLOCKED" as const,reason});
  if (!parsed.success) return block("INVALID_CONTEXT");
  const {ownerId,nowMs,localMinute,dispatchEnabled,quietHours,alertKey,scope,minimumRelevance,relevance,verifiedGrant,alreadyRecorded,budget}=parsed.data;
  if(!dispatchEnabled||!verifiedGrant||verifiedGrant.ownerId!==ownerId||verifiedGrant.alertKey!==alertKey||
     verifiedGrant.scope!==scope||verifiedGrant.expiresAtMs<=nowMs) return block("ALERT_NOT_APPROVED");
  if(alreadyRecorded) return block("ALREADY_RECORDED");
  if(relevance<minimumRelevance) return block("RELEVANCE_BELOW_LIMIT");
  if(quietHours){
    const start=quietHours.startMinute,end=quietHours.endMinute;
    // Equal endpoints represent a full-day quiet period; no implicit override.
    if(start===end||(start<end?localMinute>=start&&localMinute<end:localMinute>=start||localMinute<end)){
      return block("QUIET_HOURS");
    }
  }
  if(BigInt(budget.spentMicrousd)+BigInt(budget.reservedMicrousd)+BigInt(budget.quoteMicrousd)>BigInt(budget.limitMicrousd)){
    return block("SUB_BUDGET_EXCEEDED");
  }
  return {status:"PREPARED" as const,scope,alertKey};
}
