export interface ProjectedScheduledSlot {
  readonly scheduledFor: string;
  readonly timeIdentity: string;
}

function isUtcInstant(value: string): boolean {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) && new Date(epoch).toISOString() === value;
}

function normalizeSlot(slot: ProjectedScheduledSlot): ProjectedScheduledSlot {
  const { scheduledFor, timeIdentity } = slot;
  if (!isUtcInstant(scheduledFor)) throw new RangeError('INVALID_SCHEDULED_SLOT_INSTANT');
  if (timeIdentity === scheduledFor) return slot;
  const civil = /^civil:(UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+):(20\d\d-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d)$/.exec(timeIdentity);
  if (!civil || civil[0] !== timeIdentity || !isUtcInstant(civil[2] + ':00.000Z')) {
    throw new RangeError('INVALID_SCHEDULED_SLOT_IDENTITY');
  }
  return slot;
}

/**
 * Compare two already projected, scheduled slots scoped to the same routine.
 * A civil identity survives an offset adjustment; an instant protects the
 * case where a revision changes the projection kind. No reads or writes.
 * Callers must compare only against verified schedule history for that routine.
 */
export function sameScheduledSlot(a: ProjectedScheduledSlot, b: ProjectedScheduledSlot): boolean {
  const left = normalizeSlot(a);
  const right = normalizeSlot(b);
  return left.timeIdentity === right.timeIdentity || left.scheduledFor === right.scheduledFor;
}
