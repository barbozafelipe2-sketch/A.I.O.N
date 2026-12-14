import {createHash} from "node:crypto";
import {z} from "zod";
import {canonicalInstant} from "./google-api.js";

// Interrupted Workspace export recovery (Fase 05, pure planner). An export is
// keyed by a deterministic digest of (owner, source, destination, format,
// payload hash): recovering an interrupted export re-derives the same key and
// RESUMES or REUSES the recorded attempt instead of creating a second copy in
// Drive/Docs/Sheets. UNCERTAIN attempts are held for reconciliation — never
// blindly retried, because the first attempt may already have landed.

const exportIdentity=z.object({
  ownerId:z.string().uuid(),
  sourceRef:z.string().min(1).max(512),
  destination:z.enum(["DRIVE","DOCS","SHEETS"]),
  format:z.string().min(1).max(64),
  payloadHash:z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type ExportIdentity=z.infer<typeof exportIdentity>;

export function exportKeyFor(raw:unknown):string{
  const identity=exportIdentity.parse(raw);
  return createHash("sha256").update(JSON.stringify([
    identity.ownerId,identity.sourceRef,identity.destination,identity.format,identity.payloadHash,
  ])).digest("hex");
}

export type ExportAttemptRecord={
  key:string;
  status:"PENDING"|"CONFIRMED"|"UNCERTAIN"|"FAILED";
  destinationRef:string|null;
  leaseUntil:string|null;
  payloadHash:string;
};
export type ExportRecoveryDecision=
  |{action:"CREATE"}
  |{action:"REUSE";destinationRef:string}
  |{action:"RESUME";key:string}
  |{action:"HELD";reason:"UNCERTAIN"|"LEASE_ACTIVE"|"PAYLOAD_CONFLICT"};

export function planExportRecovery(identityRaw:unknown,record:ExportAttemptRecord|null,nowIso:string):ExportRecoveryDecision{
  const identity=exportIdentity.parse(identityRaw);
  // A malformed 'now' must fail closed: Date.parse(NaN) comparisons are all
  // false, which would silently treat a live lease as expired and RESUME a
  // second copy of the export.
  canonicalInstant.parse(nowIso);
  const key=exportKeyFor(identity);
  if(!record)return {action:"CREATE"};
  if(record.key!==key||record.payloadHash!==identity.payloadHash)return {action:"HELD",reason:"PAYLOAD_CONFLICT"};
  if(record.status==="CONFIRMED"&&record.destinationRef)return {action:"REUSE",destinationRef:record.destinationRef};
  if(record.status==="UNCERTAIN")return {action:"HELD",reason:"UNCERTAIN"};
  if(record.status==="FAILED")return {action:"RESUME",key};
  // PENDING: resume only once the previous worker's lease has expired.
  if(record.leaseUntil&&Date.parse(record.leaseUntil)>Date.parse(nowIso))return {action:"HELD",reason:"LEASE_ACTIVE"};
  return {action:"RESUME",key};
}
