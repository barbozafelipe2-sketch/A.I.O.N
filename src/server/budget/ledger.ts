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
  /** False records all actual costs without applying spending thresholds. */
  enforceLimits?: boolean;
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
  /**
   * A HELD reservation older than this instant is stale: the expiry
   * sweep moves it to UNCERTAIN (funds keep holding — expiry is not
   * proof of non-charge) until reconciliation resolves it by operation
   * id, via settle with the real cost or release with proof.
   */
  expiresAt: number;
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
      | "DUPLICATE_RESERVATION"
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
  if (!Number.isFinite(exact) || exact < 0 || !Number.isSafeInteger(Math.ceil(exact))) {
    throw new BudgetError("INVALID_AMOUNT", "quote must round to a non-negative safe integer");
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

/** Default hold lifetime: a dispatch that has not settled or been
 *  released within this window is stale and must be reconciled. */
export const DEFAULT_RESERVATION_TTL_MS = 15 * 60_000;

export class BudgetLedger {
  private buckets = new Map<string, Bucket>();
  private reservations = new Map<string, Reservation>();
  private ledger: LedgerEntry[] = [];
  private controls = new Map<string, SystemControl>();
  private settledEvents = new Map<string, LedgerEntry>();
  private mutex = new AsyncMutex();
  private readonly reservationTtlMs: number;

  constructor(
    private readonly limits: BudgetLimits,
    options: { reservationTtlMs?: number } = {},
  ) {
    if(![limits.dailyLimitMicrousd,limits.monthlyLimitMicrousd,limits.missionLimitMicrousd]
      .every(n=>Number.isSafeInteger(n)&&n>=0))
      throw new BudgetError("INVALID_AMOUNT","budget limits must be non-negative safe integers");
    this.reservationTtlMs = options.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;
    if (!Number.isSafeInteger(this.reservationTtlMs) || this.reservationTtlMs <= 0) {
      throw new BudgetError("INVALID_AMOUNT", "reservation TTL must be a positive integer");
    }
  }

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
      if(!Number.isSafeInteger(input.attemptNo)||input.attemptNo<1||!Number.isSafeInteger(input.now)||
        input.now<0||!Number.isSafeInteger(input.now+this.reservationTtlMs))
        throw new BudgetError("INVALID_AMOUNT","invalid attempt or timestamp");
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
      // One live reservation per (operation, attempt): a second hold for
      // the same attempt would double-count the same dispatch. A prior
      // RELEASED reservation does not block — release only happens with
      // proof nothing executed, so the attempt may legitimately retry.
      for (const prior of this.reservations.values()) {
        if (
          prior.userId === input.userId &&
          prior.operationId === input.operationId &&
          prior.attemptNo === input.attemptNo &&
          prior.status !== "RELEASED"
        ) {
          throw new BudgetError(
            "DUPLICATE_RESERVATION",
            `operation ${input.operationId} attempt ${input.attemptNo} already has a ${prior.status} reservation`,
          );
        }
      }
      const buckets = this.applicableBuckets(input.userId, input.rootTaskId ?? null, input.now);
      for (const b of buckets) {
        if (!Number.isSafeInteger(b.reservedMicrousd + amount)) {
          throw new BudgetError("INVALID_AMOUNT", "reservation exceeds safe accounting range");
        }
        if (this.limits.enforceLimits !== false && amount > b.limitMicrousd - b.spentMicrousd - b.reservedMicrousd) {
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
        expiresAt: input.now + this.reservationTtlMs,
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
      const actual = quoteMicrousd(input.actualMicrousd);
      if(!input.eventKey||!Number.isSafeInteger(input.now)||input.now<0)
        throw new BudgetError("INVALID_AMOUNT","invalid receipt key or timestamp");
      const previous=this.settledEvents.get(input.eventKey);
      if(previous){
        if(previous.reservationId!==r.id||previous.amountMicrousd!==actual||previous.accuracy!==input.accuracy)
          throw new BudgetError("INVALID_AMOUNT","conflicting settlement replay");
        return {reservation:{...r},overrun:actual>r.amountMicrousd,duplicate:true};
      }
      if (r.status !== "HELD" && r.status !== "UNCERTAIN") {
        throw new BudgetError("RESERVATION_NOT_HELD", `reservation is ${r.status}`);
      }
      const buckets = r.bucketRefs.map((ref) =>
        this.bucketFor(r.userId, ref.scope, ref.bucketKey, r.createdAt),
      );
      // Check every bucket before mutating any of them. An unrepresentable
      // cost remains held for explicit reconciliation, never rounded away.
      if(buckets.some(b=>!Number.isSafeInteger(b.spentMicrousd+actual)||b.reservedMicrousd<r.amountMicrousd))
        throw new BudgetError("INVALID_AMOUNT","settlement exceeds safe accounting range");
      for (const b of buckets) {
        b.reservedMicrousd -= r.amountMicrousd;
        b.spentMicrousd += actual;
        b.version += 1;
      }
      r.status = "SETTLED";
      r.settledAt = input.now;
      const entry:LedgerEntry={
        id: newId("led"),
        userId: r.userId,
        reservationId: r.id,
        operationId: r.operationId,
        entryType: "CHARGE",
        accuracy: input.accuracy,
        amountMicrousd: actual,
        eventKey: input.eventKey,
        createdAt: input.now,
      };
      this.ledger.push(entry);
      this.settledEvents.set(input.eventKey,entry);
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
      // HELD releases on proof; UNCERTAIN is exactly the state that waits
      // for that proof, so it releases on proof too. Without proof an
      // UNCERTAIN reservation stays UNCERTAIN — never silently freed.
      if (r.status !== "HELD" && r.status !== "UNCERTAIN") {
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

  // --- expiry + reconciliation by operation id --------------------------------

  /**
   * Expiry sweep: every HELD reservation past its TTL becomes UNCERTAIN.
   * Funds keep holding — expiry proves nothing about whether the
   * provider charged; only reconciliation (settle with the real cost,
   * or release with proof of non-charge) resolves the hold. Returns the
   * reservations that transitioned, so the caller can drive recovery.
   */
  async expireStaleReservations(now: number): Promise<Reservation[]> {
    return this.mutex.run(() => {
      const expired: Reservation[] = [];
      for (const r of this.reservations.values()) {
        if (r.status === "HELD" && r.expiresAt <= now) {
          r.status = "UNCERTAIN";
          expired.push({ ...r });
        }
      }
      return expired;
    });
  }

  /** All reservations recorded for one operation, oldest attempt first. */
  async findByOperation(userId: string, operationId: string): Promise<Reservation[]> {
    return this.mutex.run(() =>
      [...this.reservations.values()]
        .filter((r) => r.userId === userId && r.operationId === operationId)
        .sort((a, b) => a.attemptNo - b.attemptNo)
        .map((r) => ({ ...r })),
    );
  }

  /**
   * Resolve a HELD/UNCERTAIN reservation located by its operation id —
   * the recovery path after a crash, a timeout or an expired hold, when
   * the caller knows the operation but not the reservation id. SETTLE
   * records the real (proven) cost; RELEASE frees the hold only with
   * proof of non-charge. Anything else leaves the hold untouched.
   */
  async reconcileByOperation(input: {
    userId: string;
    operationId: string;
    attemptNo: number;
    resolution:
      | {
          type: "SETTLE";
          actualMicrousd: number;
          accuracy: "ESTIMATED" | "REPORTED" | "VERIFIED";
          eventKey: string;
        }
      | { type: "RELEASE"; provenNotCharged: boolean };
    now: number;
  }): Promise<{ reservation: Reservation; duplicate: boolean }> {
    const found = await this.mutex.run(() => {
      for (const r of this.reservations.values()) {
        if (
          r.userId === input.userId &&
          r.operationId === input.operationId &&
          r.attemptNo === input.attemptNo
        ) {
          return { ...r };
        }
      }
      return null;
    });
    if (!found) {
      throw new BudgetError(
        "RESERVATION_NOT_FOUND",
        `no reservation for operation ${input.operationId} attempt ${input.attemptNo}`,
      );
    }
    // SETTLE delegates unconditionally: settle() itself answers an
    // idempotent replay (same eventKey) with duplicate:true and rejects
    // a conflicting confirmation on a terminal reservation. RELEASE on
    // a terminal reservation is a caller error and is rejected here.
    if (
      input.resolution.type === "RELEASE" &&
      (found.status === "SETTLED" || found.status === "RELEASED")
    ) {
      throw new BudgetError("RESERVATION_NOT_HELD", `reservation is ${found.status}`);
    }
    if (input.resolution.type === "SETTLE") {
      const { reservation, duplicate } = await this.settle({
        reservationId: found.id,
        actualMicrousd: input.resolution.actualMicrousd,
        accuracy: input.resolution.accuracy,
        eventKey: input.resolution.eventKey,
        now: input.now,
      });
      return { reservation, duplicate };
    }
    const reservation = await this.release({
      reservationId: found.id,
      provenNotCharged: input.resolution.provenNotCharged,
      now: input.now,
    });
    return { reservation, duplicate: false };
  }

  async getReservation(id: string): Promise<Reservation | null> {
    const r = this.reservations.get(id);
    return r ? { ...r } : null;
  }

  async ledgerEntries(userId: string): Promise<LedgerEntry[]> {
    return this.ledger.filter((e) => e.userId === userId).map((e) => ({ ...e }));
  }
}
