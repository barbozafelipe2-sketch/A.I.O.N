import { describe, expect, it } from "vitest";
import { planDailyBriefing } from "../../src/server/operations/daily-briefing.js";

const base = {
  ownerId:"synthetic-owner", nowMs:Date.parse("2026-03-08T12:00:00Z"), optedIn:true,
  maxLatenessMinutes:30, alreadyRecordedKeys:[],
  counts:{calendarUpcoming:null,priorityOpen:0,pendingApprovals:2},
};
describe("Phase 09 daily briefing draft", ()=>{
  it("keeps 08:00 New York on either side of the DST change", ()=>{
    expect(planDailyBriefing({...base,nowMs:Date.parse("2026-03-07T13:00:00Z")})).toMatchObject({
      status:"PREPARED",scheduledFor:"2026-03-07T13:00:00.000Z",
    });
    expect(planDailyBriefing(base)).toMatchObject({
      status:"PREPARED",scheduledFor:"2026-03-08T12:00:00.000Z",modelCalls:0,counts:base.counts,
    });
  });
  it("does not prepare outside the confirmed window or without opt-in", ()=>{
    expect(planDailyBriefing({...base,nowMs:base.nowMs-1}).status).toBe("NOT_DUE");
    expect(planDailyBriefing({...base,nowMs:base.nowMs+30*60_000}).status).toBe("NOT_DUE");
    expect(planDailyBriefing({...base,optedIn:false}).status).toBe("DISABLED");
  });
  it("deduplicates by owner and civil date, not by poll time or content", ()=>{
    const first=planDailyBriefing(base);
    expect(first.status).toBe("PREPARED");
    if(first.status!=="PREPARED") return;
    const second=planDailyBriefing({...base,nowMs:base.nowMs+60_000,alreadyRecordedKeys:[first.dedupeKey]});
    expect(second.status).toBe("ALREADY_RECORDED");
    const other=planDailyBriefing({...base,ownerId:"other-owner",alreadyRecordedKeys:[first.dedupeKey]});
    expect(other.status).toBe("PREPARED");
  });
});
