import {describe,expect,it} from "vitest";
import {projectExpiredCivilPrefix} from "../../src/server/routines/civil-window.js";

const daily={schemaVersion:1,kind:"DAILY",startAt:"2026-01-01T05:00:00.000Z",
  timezone:"America/New_York",localTime:"09:00",dstGapPolicy:"SKIP",dstFoldPolicy:"EARLIEST"} as const;
// 2026-01-01 09:00 EST = 14:00Z; each day 14:00Z (EST) until Mar 8 (EDT 13:00Z).
const due="2026-01-01T14:00:00.000Z";

describe("civil expired prefix (F04 routine recovery windows)",()=>{
  it("returns null when nothing is expired yet",()=>{
    expect(projectExpiredCivilPrefix(daily,due,"2026-01-01T15:00:00.000Z",3600)).toBeNull();
  });
  it("summarizes a long expired prefix and names the next eligible slot",()=>{
    // now = Jan 11 14:00Z, lateness 1h => boundary Jan 11 13:00Z.
    // Slots Jan 1..Jan 10 (14:00Z) are expired (10); Jan 11 14:00Z is eligible.
    const prefix=projectExpiredCivilPrefix(daily,due,"2026-01-11T14:00:00.000Z",3600);
    expect(prefix).toEqual({firstScheduledFor:due,lastScheduledFor:"2026-01-10T14:00:00.000Z",
      count:10,nextScheduledFor:"2026-01-11T14:00:00.000Z"});
  });
  it("counts across the spring DST transition without projecting every day",()=>{
    // now = Mar 10 13:00Z (EDT). Boundary = Mar 10 12:00Z.
    // Slots: Jan(31)+Feb(28)=59 through Feb 28; Mar 1..7 EST 14:00Z (7) = 66;
    // Mar 8 09:00 EDT = 13:00Z expired (67); Mar 9 13:00Z expired (68); Mar 10 13:00Z eligible.
    const prefix=projectExpiredCivilPrefix(daily,due,"2026-03-10T13:00:00.000Z",3600);
    expect(prefix?.count).toBe(68);
    expect(prefix?.lastScheduledFor).toBe("2026-03-09T13:00:00.000Z");
    expect(prefix?.nextScheduledFor).toBe("2026-03-10T13:00:00.000Z");
  });
  it("skips a DST-gap slot instead of counting it",()=>{
    const gapDaily={...daily,localTime:"02:30"};
    // Mar 8 2026 02:30 does not exist in New York (spring forward) -> SKIP.
    // Due Mar 6 02:30 EST = 07:30Z. now Mar 10 08:00Z, lateness 0 => boundary Mar 10 08:00Z.
    // Slots: Mar 6, Mar 7 expired; Mar 8 null (not counted); Mar 9 06:30Z, Mar 10 06:30Z expired.
    const prefix=projectExpiredCivilPrefix(gapDaily,"2026-03-06T07:30:00.000Z","2026-03-10T08:00:00.000Z",0);
    expect(prefix?.count).toBe(4);
    expect(prefix?.lastScheduledFor).toBe("2026-03-10T06:30:00.000Z");
    expect(prefix?.nextScheduledFor).toBe("2026-03-11T06:30:00.000Z");
  });
  it("handles WEEKLY schedules",()=>{
    const weekly={schemaVersion:1,kind:"WEEKLY",weekdays:[1],startAt:"2026-01-01T05:00:00.000Z",
      timezone:"America/New_York",localTime:"09:00",dstGapPolicy:"SKIP",dstFoldPolicy:"EARLIEST"} as const;
    // Mondays: Jan 5, 12, 19 14:00Z. Due Jan 5; now Jan 20 14:00Z, lateness 0.
    const prefix=projectExpiredCivilPrefix(weekly,"2026-01-05T14:00:00.000Z","2026-01-20T14:00:00.000Z",0);
    expect(prefix).toEqual({firstScheduledFor:"2026-01-05T14:00:00.000Z",
      lastScheduledFor:"2026-01-19T14:00:00.000Z",count:3,nextScheduledFor:"2026-01-26T14:00:00.000Z"});
  });
  it("handles MONTHLY schedules and endAt",()=>{
    const monthly={schemaVersion:1,kind:"MONTHLY",dayOfMonth:15,monthDayPolicy:"LAST_DAY",
      startAt:"2026-01-01T05:00:00.000Z",endAt:"2026-04-01T00:00:00.000Z",
      timezone:"America/New_York",localTime:"09:00",dstGapPolicy:"SKIP",dstFoldPolicy:"EARLIEST"} as const;
    // Slots Jan 15, Feb 15, Mar 15 (all < endAt). now May 1, lateness 0 => all expired, no next.
    const prefix=projectExpiredCivilPrefix(monthly,"2026-01-15T14:00:00.000Z","2026-05-01T00:00:00.000Z",0);
    expect(prefix?.count).toBe(3);
    expect(prefix?.nextScheduledFor).toBeNull();
  });
  it("throws on an off-schedule cursor",()=>{
    expect(()=>projectExpiredCivilPrefix(daily,"2026-01-01T15:00:00.000Z","2026-02-01T00:00:00.000Z",0))
      .toThrowError("OFF_SCHEDULE_CURSOR");
  });
  it("fails closed when the expired prefix exceeds the 20,000-slot ceiling (audit O4)",()=>{
    const ancient={...daily,startAt:"2000-01-01T05:00:00.000Z"};
    // 2000-01-02 09:00 EST = 14:00Z (due is Jan 2: the projection starts
    // from the previous civil day, and 1999 is outside the supported
    // 2000-2099 range). 20,090 daily slots expire before 2055-01-03, so
    // the projection must refuse instead of counting them.
    expect(()=>projectExpiredCivilPrefix(ancient,"2000-01-02T14:00:00.000Z","2055-01-03T00:00:00.000Z",0))
      .toThrowError("CIVIL_RECOVERY_WINDOW_TOO_LARGE");
  },30_000); // reaching the ceiling means stepping 20,001 civil days: slow by design
  it("counts the autumn fold day once, at its earliest occurrence (audit O4)",()=>{
    const foldDaily={...daily,localTime:"01:30"};
    // Nov 1 2026: 01:30 occurs twice in New York (EDT 05:30Z, then EST 06:30Z);
    // dstFoldPolicy EARLIEST keeps only the first. Due Oct 30 01:30 EDT = 05:30Z;
    // now Nov 2 06:00Z, lateness 0 => Oct 30, Oct 31 and Nov 1 expired (3, not 4);
    // Nov 2 01:30 EST = 06:30Z is the next eligible slot.
    const prefix=projectExpiredCivilPrefix(foldDaily,"2026-10-30T05:30:00.000Z","2026-11-02T06:00:00.000Z",0);
    expect(prefix).toEqual({firstScheduledFor:"2026-10-30T05:30:00.000Z",
      lastScheduledFor:"2026-11-01T05:30:00.000Z",count:3,nextScheduledFor:"2026-11-02T06:30:00.000Z"});
  });
});
