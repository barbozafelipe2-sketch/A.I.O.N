import {describe,expect,it} from "vitest";
import {canTransition,taskStates} from "../../src/server/queue/state-machine.js";
const evidence={authorized:true,reason:"test",dependenciesReady:true,leaseValid:true,reservationValid:true,checkpointCommitted:true,criteriaVerified:true,definitiveFailure:true,cancellationConfirmed:true,conditionResolved:true,retrySafe:true,attempts:1,retryDue:true};
describe("task transition safety",()=>{
  it("never reopens a terminal state",()=>{for(const from of ["COMPLETED","FAILED","CANCELLED"] as const)for(const to of taskStates)expect(canTransition(from,to,evidence)).toBe(false);});
  it("blocks uncertain effects from completion, cancellation and retry",()=>{for(const to of ["COMPLETED","CANCELLED","RETRY_SCHEDULED","QUEUED"] as const)expect(canTransition("RECONCILING",to,{...evidence,effectUncertain:true})).toBe(false);});
  it("requires evidence of completion, lease and retry ceiling",()=>{
    expect(canTransition("RUNNING","COMPLETED",{...evidence,criteriaVerified:false})).toBe(false);
    expect(canTransition("QUEUED","RUNNING",{...evidence,leaseValid:false})).toBe(false);
    expect(canTransition("RUNNING","RETRY_SCHEDULED",{...evidence,attempts:4})).toBe(false);
    expect(canTransition("RUNNING","QUEUED",evidence)).toBe(true);
  });
});
