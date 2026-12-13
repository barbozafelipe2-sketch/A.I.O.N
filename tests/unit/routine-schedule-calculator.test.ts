import {describe,expect,it} from "vitest";
import {nextUtcRoutineOccurrence as next} from "../../src/server/routines/schedule-calculator.js";

const anchor="2024-02-29T23:50:00.000Z";
const single={kind:"ONCE",schemaVersion:1,timezone:"UTC",startAt:anchor};
const repeating={...single,kind:"INTERVAL",intervalMinutes:20};
describe("inert F04 UTC schedule projection",()=>{
  it("starts inclusively and does not repeat an ONCE occurrence at the cursor",()=>{
    expect(next(single,null)).toEqual({scheduledFor:anchor,timeIdentity:anchor,
      intendedLocalTime:"2024-02-29T23:50:00.000",timezone:"UTC",offsetMinutes:0});
    expect(next(single,anchor)).toBeNull();
    expect(next(single,"2024-02-29T23:49:59.999Z")?.scheduledFor).toBe(anchor);
  });
  it("anchors the interval across a month transition and uses an exclusive end",()=>{
    const endAt="2024-03-01T00:30:00.000Z",spec={...repeating,endAt};
    expect(next(spec,"2024-03-01T00:05:00.000Z")?.scheduledFor).toBe("2024-03-01T00:10:00.000Z");
    expect(next(spec,"2024-03-01T00:10:00.000Z")).toBeNull();
    expect(next({...repeating,intervalMinutes:1},anchor)?.timeIdentity).toBe("2024-02-29T23:51:00.000Z");
    expect(next({...single,startAt:"2024-02-29T23:51:00.000Z"},null)?.timeIdentity)
      .toBe(next({...repeating,intervalMinutes:1},anchor)?.timeIdentity);
  });
  it("rejects invalid dates, incompatible fields and unimplemented wall-clock kinds",()=>{
    expect(()=>next({...single,startAt:"2025-02-29T03:00:00.000Z"},null)).toThrow();
    expect(()=>next({...single,intervalMinutes:10},null)).toThrow();
    expect(()=>next({...repeating,intervalMinutes:0},null)).toThrow();
    expect(()=>next({...repeating,endAt:anchor},null)).toThrow("ROUTINE_WINDOW_INVALID");
    expect(()=>next({...single,kind:"DAILY",localTime:"02:30"},null)).toThrow();
    expect(()=>next({...single,timezone:"America/New_York"},null)).toThrow();
  });
  it("does not overflow when an otherwise valid interval extends beyond the calendar domain",()=>{
    expect(next({...repeating,intervalMinutes:Number.MAX_SAFE_INTEGER},anchor)).toBeNull();
    expect(next({...repeating,startAt:"9999-12-31T23:59:59.999Z"},null)?.scheduledFor).toBe("9999-12-31T23:59:59.999Z");
    expect(next({...repeating,startAt:"9999-12-31T23:59:59.999Z"},"9999-12-31T23:59:59.999Z")).toBeNull();
  });
});
