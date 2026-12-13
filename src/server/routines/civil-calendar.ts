type CivilRecurrence =
  | { kind: 'DAILY' }
  | { kind: 'WEEKLY'; weekdays: readonly number[] }
  | { kind: 'MONTHLY'; dayOfMonth: number; monthDayPolicy: 'SKIP' | 'LAST_DAY' };

const dayMs = 86_400_000;
const lastSupportedYear = 2099;

function parseDay(value: string): Date {
  if (!/^20\d\d-\d\d-\d\d$/.test(value)) throw new RangeError('INVALID_ROUTINE_CIVIL_DATE');
  const parsed = new Date(value + 'T00:00:00.000Z');
  if (!Number.isFinite(parsed.valueOf()) || civilLabel(parsed) !== value) {
    throw new RangeError('INVALID_ROUTINE_CIVIL_DATE');
  }
  return parsed;
}

function civilLabel(value: Date): string {
  return value.toISOString().slice(0, 10);
}

// UTC is used only as Gregorian date arithmetic. The caller resolves the chosen
// date and wall minute in the intended zone; this step never yields an instant.
export function nextCivilDate(spec: CivilRecurrence, afterDate: string): string | null {
  const cursor = parseDay(afterDate);
  const supportedLabel = (next: Date) => next.getUTCFullYear() <= lastSupportedYear ? civilLabel(next) : null;
  switch (spec.kind) {
    case 'DAILY':
      return supportedLabel(new Date(cursor.valueOf() + dayMs));
    case 'WEEKLY': {
      const { weekdays } = spec;
      const allowed = new Set(weekdays);
      if (
        !Array.isArray(weekdays) || weekdays.length < 1 || weekdays.length > 7 ||
        allowed.size !== weekdays.length || ![...allowed].every(day => Number.isInteger(day) && day >= 1 && day <= 7)
      ) throw new RangeError('INVALID_ROUTINE_ISO_WEEKDAYS');
      for (let offset = 1; offset <= 7; offset++) {
        const next = new Date(cursor.valueOf() + offset * dayMs);
        if (allowed.has(next.getUTCDay() || 7)) return supportedLabel(next);
      }
      return null;
    }
    case 'MONTHLY': {
      const { dayOfMonth, monthDayPolicy } = spec;
      if (
        !Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31 ||
        (monthDayPolicy !== 'SKIP' && monthDayPolicy !== 'LAST_DAY')
      ) throw new RangeError('INVALID_ROUTINE_MONTH_DAY');
      // Every pair of consecutive months contains a month of at least 31 days.
      // Inspect current plus at most two future months, with no backlog scan.
      const year = cursor.getUTCFullYear(), month = cursor.getUTCMonth();
      for (let offset = 0; offset <= 2; offset++) {
        const lastDay = new Date(Date.UTC(year, month + offset + 1, 0)).getUTCDate();
        if (dayOfMonth > lastDay && monthDayPolicy === 'SKIP') continue;
        const day = Math.min(lastDay, dayOfMonth);
        if (offset === 0 && cursor.getUTCDate() >= day) continue;
        return supportedLabel(new Date(Date.UTC(year, month + offset, day)));
      }
      return null;
    }
    default:
      throw new RangeError('INVALID_ROUTINE_CIVIL_KIND');
  }
}
