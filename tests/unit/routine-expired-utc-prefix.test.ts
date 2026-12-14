import {describe,expect,it} from "vitest";
import {nextUtcRoutineOccurrence,projectExpiredUtcPrefix} from "../../src/server/routines/schedule-calculator.js";

const startAt="2026-11-01T00:00:00.000Z";
const calendar={schemaVersion:1,kind:"INTERVAL",timezone:"UTC",startAt,intervalMinutes:1};
describe("F04-T12 UTC outage coverage",()=>{
  it("summarizes a month without generating thousands of skipped slots",()=>{
    const now="2026-12-01T00:00:00.000Z";
    const prefix=projectExpiredUtcPrefix(calendar,startAt,now,120);
    expect(prefix).toEqual({firstScheduledFor:startAt,lastScheduledFor:"2026-11-30T23:57:00.000Z",count:43198});
    expect(nextUtcRoutineOccurrence(calendar,prefix?.lastScheduledFor)?.scheduledFor).toBe("2026-11-30T23:58:00.000Z");
  });
  it("does not skip an occurrence with exactly the maximum permitted lateness",()=>{
    expect(projectExpiredUtcPrefix(calendar,startAt,"2026-11-01T00:01:00.000Z",60)).toBeNull();
    expect(projectExpiredUtcPrefix(calendar,startAt,"2026-11-01T00:01:00.001Z",60)?.count).toBe(1);
  });
  it("never crosses the exclusive end and does not invent a future slot",()=>{
    const ended={...calendar,endAt:"2026-11-01T00:02:00.000Z"};
    const prefix=projectExpiredUtcPrefix(ended,startAt,"2026-12-01T00:00:00.000Z",60);
    expect(prefix?.count).toBe(2);
    expect(nextUtcRoutineOccurrence(ended,prefix?.lastScheduledFor)).toBeNull();
  });
  it("rejects an off-grid cursor rather than advancing it",()=>{
    expect(()=>projectExpiredUtcPrefix(calendar,"2026-11-01T00:00:01.000Z","2026-12-01T00:00:00.000Z",60))
      .toThrow("OFF_SCHEDULE_CURSOR");
  });
});
