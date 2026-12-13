const minuteMs = 60_000;
// Civil scheduling slice: only modern minute-precision dates. The search bound
// depends on the IANA offset range, not on a recurrence interval or backlog.
const searchMinutes = 26 * 60;

interface LocalWallTimeRequest {
  intendedLocalTime: string;
  timezone: string;
  dstGapPolicy: 'FIRST_VALID_SAME_DAY' | 'SKIP';
  dstFoldPolicy: 'EARLIEST';
}

export interface LocalWallTimeProjection {
  intendedLocalTime: string;
  timezone: string;
  scheduledFor: string;
  resolvedLocalTime: string;
  offsetMinutes: number;
  timeIdentity: string;
  adjustment: 'NONE' | 'DST_ADJUSTED';
}

export function projectLocalWallTime(request: LocalWallTimeRequest): LocalWallTimeProjection | null {
  const { intendedLocalTime, timezone, dstGapPolicy, dstFoldPolicy } = request;
  if (!/^20\d\d-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d$/.test(intendedLocalTime)) {
    throw new RangeError('INVALID_ROUTINE_CIVIL_MINUTE');
  }
  const center = Date.parse(intendedLocalTime + ':00.000Z');
  if (!Number.isFinite(center) || new Date(center).toISOString().slice(0, 16) !== intendedLocalTime) {
    throw new RangeError('INVALID_ROUTINE_CIVIL_MINUTE');
  }
  if (!['FIRST_VALID_SAME_DAY', 'SKIP'].includes(dstGapPolicy) || dstFoldPolicy !== 'EARLIEST') {
    throw new RangeError('INVALID_ROUTINE_DST_POLICY');
  }
  if (!/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(timezone) || timezone.length > 100) {
    throw new RangeError('INVALID_ROUTINE_TIMEZONE');
  }
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  const canonicalZone = format.resolvedOptions().timeZone;
  const intendedDate = intendedLocalTime.slice(0, 10);
  let next: { local: string; epoch: number } | null = null;
  const result = (local: string, epoch: number): LocalWallTimeProjection => ({
    intendedLocalTime,
    timezone: canonicalZone,
    scheduledFor: new Date(epoch).toISOString(),
    resolvedLocalTime: local,
    offsetMinutes: (Date.parse(local + ':00.000Z') - epoch) / minuteMs,
    timeIdentity: 'civil:' + canonicalZone + ':' + intendedLocalTime,
    adjustment: local === intendedLocalTime ? 'NONE' : 'DST_ADJUSTED',
  });

  for (let i = -searchMinutes; i <= searchMinutes; i++) {
    const epoch = center + i * minuteMs;
    const values = Object.fromEntries(format.formatToParts(epoch).map(({ type, value }) => [type, value]));
    const date = values.year + '-' + values.month + '-' + values.day;
    if (date !== intendedDate) continue;
    const local = date + 'T' + values.hour + ':' + values.minute;
    // Ascending UTC order chooses the first occurrence in a repeated hour.
    if (local === intendedLocalTime) return result(local, epoch);
    if (dstGapPolicy === 'FIRST_VALID_SAME_DAY' && local > intendedLocalTime && (!next || local < next.local)) {
      next = { local, epoch };
    }
  }
  return next ? result(next.local, next.epoch) : null;
}
