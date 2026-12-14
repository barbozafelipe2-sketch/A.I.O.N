type LatePolicy =
  | { kind: 'SKIP'; maxLatenessSeconds: number; maxCatchUp?: never }
  | { kind: 'CATCH_UP_BOUNDED'; maxLatenessSeconds: number; maxCatchUp: number };

interface NominalOccurrence {
  scheduledFor: string;
  timeIdentity: string;
}

type Disposition = 'ELIGIBLE' | 'SKIPPED_LATE' | 'SKIPPED_LIMIT';

/** Memory and CPU bound, not a default catch-up limit. The caller supplies
 * one complete, ordered recovery window; never reuse this limit per DB page. */
export const MAX_LATE_POLICY_WINDOW_SIZE = 256;

function utcMs(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) {
    throw new RangeError('INVALID_ROUTINE_RECOVERY_INSTANT');
  }
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== value) {
    throw new RangeError('INVALID_ROUTINE_RECOVERY_INSTANT');
  }
  return epoch;
}

export function classifyLateOccurrenceWindow({
  after, now, occurrences, policy,
}: {
  after: string;
  now: string;
  occurrences: readonly NominalOccurrence[];
  policy: LatePolicy;
}): Array<NominalOccurrence & { disposition: Disposition }> {
  if (!Number.isSafeInteger(policy.maxLatenessSeconds) || policy.maxLatenessSeconds < 0) {
    throw new RangeError('INVALID_ROUTINE_LATENESS_LIMIT');
  }
  let limit: number;
  switch (policy.kind) {
    case 'SKIP':
      if ('maxCatchUp' in policy) throw new RangeError('INVALID_ROUTINE_CATCH_UP_LIMIT');
      limit = MAX_LATE_POLICY_WINDOW_SIZE;
      break;
    case 'CATCH_UP_BOUNDED':
      if (!Number.isSafeInteger(policy.maxCatchUp) || policy.maxCatchUp < 1 || policy.maxCatchUp > MAX_LATE_POLICY_WINDOW_SIZE) {
        throw new RangeError('INVALID_ROUTINE_CATCH_UP_LIMIT');
      }
      limit = policy.maxCatchUp;
      break;
    default:
      throw new RangeError('INVALID_ROUTINE_LATE_POLICY');
  }
  const end = utcMs(now);
  let previous = utcMs(after), used = 0;
  if (previous > end || occurrences.length > MAX_LATE_POLICY_WINDOW_SIZE) {
    throw new RangeError('INVALID_ROUTINE_RECOVERY_WINDOW');
  }
  const maxLatenessMs = BigInt(policy.maxLatenessSeconds) * 1000n;
  const identities = new Set<string>();
  const result: Array<NominalOccurrence & { disposition: Disposition }> = [];
  for (const { scheduledFor, timeIdentity } of occurrences) {
    const nominal = utcMs(scheduledFor);
    if (nominal <= previous || nominal > end || typeof timeIdentity !== 'string' ||
      timeIdentity.trim() !== timeIdentity || timeIdentity.length === 0 || timeIdentity.length > 160 ||
      identities.has(timeIdentity)) throw new RangeError('INVALID_ROUTINE_NOMINAL_OCCURRENCE');
    previous = nominal;
    identities.add(timeIdentity);
    const disposition = BigInt(end - nominal) > maxLatenessMs ? 'SKIPPED_LATE'
      : used >= limit ? 'SKIPPED_LIMIT' : 'ELIGIBLE';
    if (disposition === 'ELIGIBLE') used++;
    result.push({ scheduledFor, timeIdentity, disposition });
  }
  return result;
}

/** Project at most one job over a complete recovery window for this routine.
 * A future caller must revalidate usefulness/authorization under its routine lock
 * and persist coverage and job atomically. This helper does neither. */
export function planCoalescedOccurrence({after, now, occurrences, maxLatenessSeconds, recoveryAuthorized}: {
  after: string;
  now: string;
  occurrences: readonly NominalOccurrence[];
  maxLatenessSeconds: number;
  recoveryAuthorized: boolean;
}) {
  const decisions = classifyLateOccurrenceWindow({
    after, now, occurrences, policy: {kind: 'SKIP', maxLatenessSeconds},
  });
  const eligible = decisions.filter(slot => slot.disposition === 'ELIGIBLE');
  const first = eligible[0];
  const last = eligible.at(-1);
  if (recoveryAuthorized !== true || !first || !last) return {decisions, occurrence: null};
  // Only actual nominal slots define the key. A retry at a different clock
  // tick with the same covered slots must not get a different identity.
  const coveredWindow = {
    firstScheduledFor: first.scheduledFor,
    lastScheduledFor: last.scheduledFor,
    count: eligible.length,
  };
  return {
    decisions,
    occurrence: {
      scheduledFor: last.scheduledFor,
      timeIdentity: `window:${first.scheduledFor}:${last.scheduledFor}`,
      kind: 'COALESCED' as const,
      coveredWindow,
    },
  };
}
