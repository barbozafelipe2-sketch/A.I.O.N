import { describe, expect, it } from 'vitest';
import { projectLocalWallTime } from '../../src/server/routines/local-wall-time';

const project = (
  intendedLocalTime: string,
  timezone = 'America/New_York',
  dstGapPolicy: 'FIRST_VALID_SAME_DAY' | 'SKIP' = 'FIRST_VALID_SAME_DAY',
) => projectLocalWallTime({ intendedLocalTime, timezone, dstGapPolicy, dstFoldPolicy: 'EARLIEST' });

describe('independent civil-minute projection', () => {
  it('keeps wall time fixed across the spring jump, without assuming UTC days are 24 hours apart', () => {
    expect(project('2026-03-07T09:00')).toMatchObject({ scheduledFor: '2026-03-07T14:00:00.000Z', offsetMinutes: -300 });
    expect(project('2026-03-08T09:00')).toMatchObject({ scheduledFor: '2026-03-08T13:00:00.000Z', offsetMinutes: -240 });
  });
  it('adjusts a missing minute to the first valid minute of the same date, or skips by policy', () => {
    expect(project('2026-03-08T02:30')).toMatchObject({
      scheduledFor: '2026-03-08T07:00:00.000Z', resolvedLocalTime: '2026-03-08T03:00',
      timeIdentity: 'civil:America/New_York:2026-03-08T02:30', adjustment: 'DST_ADJUSTED', offsetMinutes: -240,
    });
    expect(project('2026-03-08T02:30', 'America/New_York', 'SKIP')).toBeNull();
    expect(project('2011-12-30T10:00', 'Pacific/Apia')).toBeNull();
  });
  it('chooses the earlier UTC occurrence in a repeated hour and keeps the intended identity', () => {
    expect(project('2026-11-01T01:30')).toMatchObject({
      scheduledFor: '2026-11-01T05:30:00.000Z', offsetMinutes: -240,
      timeIdentity: 'civil:America/New_York:2026-11-01T01:30', adjustment: 'NONE',
    });
    expect(project('2026-11-01T02:30')).toMatchObject({ scheduledFor: '2026-11-01T07:30:00.000Z', offsetMinutes: -300 });
  });
  it('handles a half-hour jump and validates date and IANA zone input', () => {
    expect(project('2026-10-04T02:15', 'Australia/Lord_Howe')).toMatchObject({
      scheduledFor: '2026-10-03T15:30:00.000Z', resolvedLocalTime: '2026-10-04T02:30', offsetMinutes: 660,
    });
    expect(project('2028-02-29T00:01', 'UTC')).toMatchObject({ scheduledFor: '2028-02-29T00:01:00.000Z', offsetMinutes: 0 });
    expect(() => project('2026-02-29T00:01')).toThrow(RangeError);
    expect(() => project('2026-01-01T00:01', '+05:00')).toThrow(RangeError);
    expect(() => project('2026-01-01T00:01', 'America/NotAZone')).toThrow(RangeError);
  });
});
