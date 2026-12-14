import { describe,expect,it } from "vitest";
import { reviewProactivePreview } from "../../src/server/operations/proactive-preview.js";

const sample={
  ownerId:"test-owner",nowMs:100,localMinute:720,dispatchEnabled:true,quietHours:{startMinute:1320,endMinute:420},
  alertKey:"test-alert",minimumRelevance:.75,relevance:.8,scope:"IN_APP",
  verifiedGrant:{ownerId:"test-owner",alertKey:"test-alert",scope:"IN_APP",expiresAtMs:200},
  alreadyRecorded:false,budget:{limitMicrousd:100,spentMicrousd:25,reservedMicrousd:50,quoteMicrousd:25},
};
describe("Phase 09 proactive preview",()=>{
  it("requires the matching unexpired grant and stop switch",()=>{
    expect(reviewProactivePreview(sample).status).toBe("PREPARED");
    for(const fields of [{dispatchEnabled:false},{ownerId:"other-owner"},{alertKey:"other-alert"},{nowMs:200},{verifiedGrant:null}]){
      expect(reviewProactivePreview({...sample,...fields})).toMatchObject({status:"BLOCKED",reason:"ALERT_NOT_APPROVED"});
    }
  });
  it("respects quiet hours across midnight, relevance and durable dedupe",()=>{
    for(const localMinute of [1320,0,419]){
      expect(reviewProactivePreview({...sample,localMinute})).toMatchObject({reason:"QUIET_HOURS"});
    }
    expect(reviewProactivePreview({...sample,localMinute:420}).status).toBe("PREPARED");
    expect(reviewProactivePreview({...sample,relevance:.5})).toMatchObject({reason:"RELEVANCE_BELOW_LIMIT"});
    expect(reviewProactivePreview({...sample,alreadyRecorded:true})).toMatchObject({reason:"ALREADY_RECORDED"});
  });
  it("does not let missing or negative accounting imply free capacity",()=>{
    expect(reviewProactivePreview({...sample,budget:{...sample.budget,quoteMicrousd:26}})).toMatchObject({reason:"SUB_BUDGET_EXCEEDED"});
    expect(reviewProactivePreview({...sample,budget:{...sample.budget,spentMicrousd:-1}})).toMatchObject({reason:"INVALID_CONTEXT"});
    expect(reviewProactivePreview({...sample,scope:"EMAIL"})).toMatchObject({reason:"INVALID_CONTEXT"});
  });
});
