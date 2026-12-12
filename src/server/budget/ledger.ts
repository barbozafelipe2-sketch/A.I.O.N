/**
 * Budget ledger, reservations and kill switch (Blueprint 1.0, cap. 20.6.4).
 *
 * Money is integer micro-USD (1 USD = 1_000_000). Never a float. Quotes are
 * rounded UP. A reservation holds funds simultaneously in the DAILY,
 * MONTHLY and (when applicable) MISSION buckets — the ledger records the
 * expense once; the buckets are three constraints over the same money.
 *
 * Periods follow the America/New_York calendar date. A mission's budget is
 * keyed by its ROOT task: creating subtasks never resets the ceiling.
 *
 * The kill switch is per-user `system_controls`: dispatch_enabled defaults
 * to FALSE in a new environment, and every toggle increments control_epoch.
 * A dispatch authorized under an older epoch is stale and must be
 * revalidated before any external call.
 *
 * This in-memory implementation serializes mutations through one mutex,
 * mirroring the single lock order of cap. 20.6.4 for the SQL implementation:
 * system_controls → execution_locks → task → step → operation → approval →
 * budget_buckets (DAILY, MONTHLY, MISSION) → reservation.
 */

export type BudgetScope = "DAILY" | "MONTHLY" | "MISSION";

export interface BudgetLimits {
  dailyLimitMicrousd: number;
  monthlyLimitMicrousd: number;
  missionLimitMicrousd: number;
}

export interface Bucket {
  userId: string;
  scope: BudgetScope;
  bucketKey: string;
  limitMicrousd: number;
  reservedMicrousd: number;
  spentMicrousd: number;
  version: number;
}

export type ReservationStatus = "HELD" | "SETTLED" | "RELEASED" | "UNCERTAIN";

export interface Reservation {
  id: string;
  userId: string;
  operationId: string;
  attemptNo: number;
  amountMicrousd: number;
  pricingVersion: string;
  status: ReservationStatus;
  controlEpoch: number;
  createdAt: number;
  settledAt: number | null;
  /** Exact buckets this reservation holds funds in (scope + key). A
   *  reservation stays bound to its original periods until reconciliation. */
  bucketRefs: { scope: BudgetScope; bucketKey: string }[];
}

export interface LedgerEntry {
  id: string;
  userId: string;
  reservationId: string;
  operationId: string;
  entryType: "CHARGE" | "ADJUSTMENT" | "REFUND";
  accuracy: "ESTIMATED" | "REPORTED" | "VERIFIED";
  amountMicrousd: number;
  eventKey: string;
  createdAt: number;
}

export interface SystemControl {
  userId: string;
  dispatchEnabled: boolean;
  controlEpoch: number;
  reason: string | null;
  changedBy: string | null;
  updatedAt: number;
}

export class BudgetError extends Error {
  constructor(
    public readonly code:
      | "DISPATCH_DISABLED"
      | "EPOCH_STALE"
      | "INSUFFICIENT_BUDGET"
      | "PRICING_UNVERIFIED"
      | "RESERVATION_NOT_FOUND"
      | "RESERVATION_NOT_HELD"
      | "RELEASE_UNPROVEN"
      | "INVALID_AMOUNT",
    message: string,
  ) {
    super(message);
    this.name = "BudgetError";
  }
}

/** Ceiling division for money quotes: always round up, never down. */
export function quoteMicrousd(exact: number): number {
  if (!Number.isFinite(exact) || exact < 0) {
    throw new BudgetError("INVALID_AMOUNT", "quote must be a non-negative number");
  }
  return Math.ceil(exact);
}

const nyDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const nyMonth = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
});

export function dailyBucketKey(now: number): string {
  return nyDay.format(new Date(now)); // YYYY-MM-DD in America/New_York
}
export function monthlyBucketKey(now: number): string {
  return nyMonth.format(new Date(now)); // YYYY-MM in America/New_York
}

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    const prev = this.tail;
    this.tail = next;
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

let idCounter = 0;
function newId(prefix: string): string {
  idCounter += 1;
  return `${prefix}_${idCounter.toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export class BudgetLedger {
  private buckets = new Map<string, Bucket>();
  private reservations = new Map<string, Reservation>();
  private ledger: LedgerEntry[] = [];
  private controls = new Map<string, SystemControl>();
  private settledEventKeys = new Set<string>();
  private mutex = new AsyncMutex();

  constructor(private readonly limits: BudgetLimits) {}

  // --- kill switch -----------------------------------------------------------

  async getControl(userId: string): Promise<SystemControl> {
    return this.mutex.run(() => ({ ...this.ensureControl(userId, 0) }));
  }

  /** Every toggle bumps control_epoch (cap. 20.6.4). */
  async setDispatchEnabled(
    userId: string,
    enabled: boolean,
    changedBy: string,
    reason: string | null,
    now: number,
  ): Promise<SystemControl> {
    return this.mutex.run(() => {
      const c = this.ensureControl(userId, now);
      c.dispatchEnabled = enabled;
      c.controlEpoch += 1;
      c.reason = reason;
      c.changedBy = changedBy;
      c.updatedAt = now;
      return { ...c };
    });
  }

  private ensureControl(userId: string, now: number): SystemControl {
    let c = this.controls.get(userId);
    if (!c) {
      // New environment: dispatch starts DISABLED (cap. 20.6.2 system_controls).
      c = {
        userId,
        dispatchEnabled: false,
        controlEpoch: 0,
        reason: null,
        changedBy: null,
        updatedAt: now,
      };
      this.controls.set(userId, c);
    }
    return c;
  }

  // --- buckets ---------------------------------------------------------------

  private bucketFor(userId: string, scope: BudgetScope, bucketKey: string, now: number): Bucket {
    const key = `${userId}|${scope}|${bucketKey}`;
    let b = this.buckets.get(key);
    if (!b) {
      b = {
        userId,
        scope,
        bucketKey,
        limitMicrousd:
          scope === "DAILY"
            ? this.limits.dailyLimitMicrousd
            : scope === "MONTHLY"
              ? this.limits.monthlyLimitMicrousd
              : this.limits.missionLimitMicrousd,
        reservedMicrousd: 0,
        spentMicrousd: 0,
        version: 1,
      };
      this.buckets.set(key, b);
    }
    void now;
    return b;
  }

  private applicableBuckets(
    userId: string,
    rootTaskId: string | null,
    now: number,
  ): Bucket[] {
    const list = [
      this.bucketFor(userId, "DAILY", dailyBucketKey(now), now),
      this.bucketFor(userId, "MONTHLY", monthlyBucketKey(now), now),
    ];
    if (rootTaskId) list.push(this.bucketFor(userId, "MISSION", rootTaskId, now));
    return list;
  }

  async bucketSnapshot(
    userId: string,
    rootTaskId: string | null,
    now: number,
  ): Promise<Bucket[]> {
    return this.mutex.run(() =>
      this.applicableBuckets(userId, rootTaskId, now).map((b) => ({ ...b })),
    );
  }

  // --- reserve / settle / release --------------------------------------------

  /**
   * reserve(): validates the kill switch + epoch, a verifiable pricing
   * version and a bounded quote; then holds the amount in every applicable
   * bucket or in none (full rollback → WAITING_BUDGET semantics upstream).
   */
  async reserve(input: {
    userId: string;
    operationId: string;
    attemptNo: number;
    quoteMicrousd: number;
    pricingVersion: string | null;
    rootTaskId?: string | null;
    expectedEpoch?: number;
    now: number;
  }): Promise<Reservation> {
    return this.mutex.run(() => {
      const control = this.ensureControl(input.userId, input.now);
      if (!control.dispatchEnabled) {
        throw new BudgetError("DISPATCH_DISABLED", "dispatch is disabled by the kill switch");
      }
      if (input.expectedEpoch !== undefined && input.expectedEpoch !== control.controlEpoch) {
        throw new BudgetError("EPOCH_STALE", "authorization epoch is stale; revalidate");
      }
      if (!input.pricingVersion) {
        throw new BudgetError(
          "PRICING_UNVERIFIED",
          "no verifiable pricing version: paid dispatch is blocked",
        );
      }
      const amount = quoteMicrousd(input.quoteMicrousd);
      if (amount <= 0) {
        throw new BudgetError("INVALID_AMOUNT", "quote must be positive");
      }
      const buckets = this.applicableBuckets(input.userId, input.rootTaskId ?? null, input.now);
      for (const b of buckets) {
        if (b.spentMicrousd + b.reservedMicrousd + amount > b.limitMicrousd) {
          throw new BudgetError(
            "INSUFFICIENT_BUDGET",
            `bucket ${b.scope} would exceed its limit`,
          );
        }
      }
      const reservation: Reservation = {
        id: newId("res"),
        userId: input.userId,
        operationId: input.operationId,
        attemptNo: input.attemptNo,
        amountMicrousd: amount,
        pricingVersion: input.pricingVersion,
        status: "HELD",
        controlEpoch: control.controlEpoch,
        createdAt: input.now,
        settledAt: null,
        bucketRefs: buckets.map((b) => ({ scope: b.scope, bucketKey: b.bucketKey })),
      };
      for (const b of buckets) {
        b.reservedMicrousd += amount;
        b.version += 1;
      }
      this.reservations.set(reservation.id, reservation);
      return { ...reservation };
    });
  }

  /** settle(): idempotent by eventKey. Records the REAL cost, even above the hold. */
  async settle(input: {
    reservationId: string;
    actualMicrousd: number;
    accuracy: "ESTIMATED" | "REPORTED" | "VERIFIED";
    eventKey: string;
    now: number;
  }): Promise<{ reservation: Reservation; overrun: boolean; duplicate: boolean }> {
    return this.mutex.run(() => {
      const r = this.reservations.get(input.reservationId);
      if (!r) throw new BudgetError("RESERVATION_NOT_FOUND", "unknown reservation");
      if (this.settledEventKeys.has(input.eventKey)) {
        return { reservation: { ...r }, overrun: false, duplicate: true };
      }
      if (r.status !== "HELD" && r.status !== "UNCERTAIN") {
        throw new BudgetError("RESERVATION_NOT_HELD", `reservation is ${r.status}`);
      }
      const actual = quoteMicrousd(input.actualMicrousd);
      const buckets = r.bucketRefs.map((ref) =>
        this.bucketFor(r.userId, ref.scope, ref.bucketKey, r.createdAt),
      );
      for (const b of buckets) {
        b.reservedMicrousd -= r.amountMicrousd;
        b.spentMicrousd += actual;
        b.version += 1;
      }
      r.status = "SETTLED";
      r.settledAt = input.now;
      this.settledEventKeys.add(input.eventKey);
      this.ledger.push({
        id: newId("led"),
        userId: r.userId,
        reservationId: r.id,
        operationId: r.operationId,
        entryType: "CHARGE",
        accuracy: input.accuracy,
        amountMicrousd: actual,
        eventKey: input.eventKey,
        createdAt: input.now,
      });
      return { reservation: { ...r }, overrun: actual > r.amountMicrousd, duplicate: false };
    });
  }

  /**
   * release(): only with proof that nothing was charged/executed. A timeout
   * or a lost response is NOT proof — the reservation goes UNCERTAIN and
   * keeps holding funds until reconciliation.
   */
  async release(input: {
    reservationId: string;
    provenNotCharged: boolean;
    now: number;
  }): Promise<Reservation> {
    return this.mutex.run(() => {
      const r = this.reservations.get(input.reservationId);
      if (!r) throw new BudgetError("RESERVATION_NOT_FOUND", "unknown reservation");
      if (r.status !== "HELD") {
        throw new BudgetError("RESERVATION_NOT_HELD", `reservation is ${r.status}`);
      }
      if (!input.provenNotCharged) {
        r.status = "UNCERTAIN";
        throw new BudgetError(
          "RELEASE_UNPROVEN",
          "no proof of non-charge: reservation stays UNCERTAIN and keeps holding funds",
        );
      }
      const buckets = r.bucketRefs.map((ref) =>
        this.bucketFor(r.userId, ref.scope, ref.bucketKey, r.createdAt),
      );
      for (const b of buckets) {
        b.reservedMicrousd -= r.amountMicrousd;
        b.version += 1;
      }
      r.status = "RELEASED";
      r.settledAt = input.now;
      return { ...r };
    });
  }

  async getReservation(id: string): Promise<Reservation | null> {
    const r = this.reservations.get(id);
    return r ? { ...r } : null;
  }

  async ledgerEntries(userId: string): Promise<LedgerEntry[]> {
    return this.ledger.filter((e) => e.userId === userId).map((e) => ({ ...e }));
  }
}
