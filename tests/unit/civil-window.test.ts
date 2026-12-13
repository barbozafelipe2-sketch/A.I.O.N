import {describe,expect,it} from "vitest";
import {civilWindow} from "../../src/server/routines/civil-window.js";

const daily={schemaVersion:1,kind:"DAILY",startAt:"2026-01-01T00:00:00.000Z",
  timezone:"America/New_York",localTime:"02:30",dstGapPolicy:"FIRST_VALID_SAME_DAY",dstFoldPolicy:"EARLIEST"};
describe("Civil admission windows",()=>{
  it("adjusts the Miami gap and restores the intended minute next day",()=>{
    const due="2026-03-08T07:00:00.000Z";
    const result=civilWindow(daily,new Date(due),due);
    expect(result.window[0]).toMatchObject({adjustment:"DST_ADJUSTED",offsetMinutes:-240,
      timeIdentity:"civil:America/New_York:2026-03-08T02:30"});
    expect(result.slot?.scheduledFor).toBe("2026-03-09T06:30:00.000Z");
  });
  it("skips a missing wall minute and respects exclusive end",()=>{
    const due="2026-03-07T07:30:00.000Z";
    const spec={...daily,dstGapPolicy:"SKIP",endAt:"2026-03-09T06:30:00.000Z"};
    expect(civilWindow(spec,new Date(due),due).slot).toBeNull();
  });
  it("takes only the first fall fold on an ISO Sunday",()=>{
    const spec={...daily,kind:"WEEKLY",weekdays:[7],localTime:"01:30"};
    const due="2026-11-01T05:30:00.000Z",second="2026-11-01T06:30:00.000Z";
    const result=civilWindow(spec,new Date(due),second);
    expect(result.window).toHaveLength(1);
    expect(result.slot?.scheduledFor).toBe("2026-11-08T06:30:00.000Z");
    expect(()=>civilWindow(spec,new Date(second),second)).toThrow("OFF_SCHEDULE_CURSOR");
  });
  it("distinguishes short-month policies in a leap year",()=>{
    const spec={...daily,kind:"MONTHLY",dayOfMonth:31};
    const due="2028-01-31T07:30:00.000Z";
    for(const [monthDayPolicy,next] of [["LAST_DAY","2028-02-29T07:30:00.000Z"],["SKIP","2028-03-31T06:30:00.000Z"]]){
      expect(civilWindow({...spec,monthDayPolicy},new Date(due),due).slot?.scheduledFor).toBe(next);
    }
  });
  it("fails closed on oversized recovery rather than applying catch-up per page",()=>{
    expect(()=>civilWindow(daily,new Date("2026-01-01T07:30:00Z"),"2026-02-01T00:00:00.000Z"))
      .toThrow("CIVIL_RECOVERY_WINDOW_TOO_LARGE");
  });
});
