import {describe,expect,it} from "vitest";
import {exportKeyFor,planExportRecovery} from "../../src/server/integrations/workspace/export-recovery.js";

// Complements tests/contracts/google-services.test.ts (CREATE / REUSE /
// UNCERTAIN / lease handling) with the remaining decision branches and the
// fail-closed 'now' validation.
const identity={ownerId:"00000000-0000-4000-8000-000000000001",sourceRef:"chat:1",
  destination:"DRIVE" as const,format:"pdf",payloadHash:"a".repeat(64)};
const now="2026-02-01T00:00:00.000Z";
const key=exportKeyFor(identity);
const base={key,destinationRef:null,payloadHash:identity.payloadHash};

describe("export recovery — remaining branches",()=>{
  it("resumes a FAILED attempt",()=>{
    expect(planExportRecovery(identity,{...base,status:"FAILED",leaseUntil:null},now))
      .toEqual({action:"RESUME",key});
  });
  it("holds on a payload conflict",()=>{
    expect(planExportRecovery(identity,{...base,status:"PENDING",leaseUntil:null,
      payloadHash:"b".repeat(64)},now)).toEqual({action:"HELD",reason:"PAYLOAD_CONFLICT"});
  });
  it("holds when the record key does not match the identity",()=>{
    expect(planExportRecovery(identity,{...base,key:"0".repeat(64),status:"PENDING",leaseUntil:null},now))
      .toEqual({action:"HELD",reason:"PAYLOAD_CONFLICT"});
  });
  it("fails closed on a malformed 'now' instead of bypassing a live lease",()=>{
    expect(()=>planExportRecovery(identity,{...base,status:"PENDING",
      leaseUntil:"2999-01-01T00:00:00.000Z"},"not-a-date")).toThrow();
  });
});
