import { describe, expect, it } from 'vitest';
import { nextCivilDate } from '../../src/server/routines/civil-calendar';
import { projectLocalWallTime } from '../../src/server/routines/local-wall-time';

describe('bounded civil calendar selection', () => {
  it('uses exclusive dates and ISO Sunday/Monday numbering', () => {
    expect(nextCivilDate({ kind: 'DAILY' }, '2026-12-31')).toBe('2027-01-01');
    expect(nextCivilDate({ kind: 'WEEKLY', weekdays: [7] }, '2026-12-12')).toBe('2026-12-13');
    expect(nextCivilDate({ kind: 'WEEKLY', weekdays: [1] }, '2026-12-13')).toBe('2026-12-14');
    expect(nextCivilDate({ kind: 'WEEKLY', weekdays: [7] }, '2026-12-13')).toBe('2026-12-20');
  });
  it('separates short-month skipping from last-day selection, with leap dates', () => {
    expect(nextCivilDate({ kind: 'MONTHLY', dayOfMonth: 31, monthDayPolicy: 'SKIP' }, '2026-01-31')).toBe('2026-03-31');
    expect(nextCivilDate({ kind: 'MONTHLY', dayOfMonth: 31, monthDayPolicy: 'LAST_DAY' }, '2026-01-31')).toBe('2026-02-28');
    expect(nextCivilDate({ kind: 'MONTHLY', dayOfMonth: 31, monthDayPolicy: 'LAST_DAY' }, '2028-01-31')).toBe('2028-02-29');
    expect(nextCivilDate({ kind: 'MONTHLY', dayOfMonth: 29, monthDayPolicy: 'SKIP' }, '2028-02-28')).toBe('2028-02-29');
  });
  it('composes with explicit wall time rather than creating UTC recurrences', () => {
    const next = nextCivilDate({ kind: 'WEEKLY', weekdays: [7] }, '2026-03-07');
    expect(projectLocalWallTime({
      intendedLocalTime: next + 'T02:30', timezone: 'America/New_York',
      dstGapPolicy: 'FIRST_VALID_SAME_DAY', dstFoldPolicy: 'EARLIEST',
    })).toMatchObject({ scheduledFor: '2026-03-08T07:00:00.000Z', adjustment: 'DST_ADJUSTED' });
  });
  it('rejects impossible dates and invalid rules, and stops at the supported boundary', () => {
    expect(() => nextCivilDate({ kind: 'DAILY' }, '2026-02-30')).toThrow(RangeError);
    expect(() => nextCivilDate({ kind: 'WEEKLY', weekdays: [0] }, '2026-12-13')).toThrow(RangeError);
    expect(() => nextCivilDate({ kind: 'WEEKLY', weekdays: [1,1] }, '2026-12-13')).toThrow(RangeError);
    expect(() => nextCivilDate({ kind: 'MONTHLY', dayOfMonth: 32, monthDayPolicy: 'SKIP' }, '2026-12-13')).toThrow(RangeError);
    expect(nextCivilDate({ kind: 'MONTHLY', dayOfMonth: 31, monthDayPolicy: 'SKIP' }, '2099-12-31')).toBeNull();
  });
});
