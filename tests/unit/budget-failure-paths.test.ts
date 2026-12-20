import { describe, expect, it } from "vitest";
import { BudgetLedger } from "@server/budget/ledger.js";
import { executeWithControls } from "@server/budget/dispatch.js";
import { InMemoryJournal } from "@server/journal/journal.js";

/**
 * Failure-path homologation for the budget ledger (AION-006, costs):
 * expired holds, UNCERTAIN recovery by operation id, duplicate
 * confirmations and the kill switch flipping mid-mission. The happy
 * paths live in budget.test.ts; this file pins what happens when
 * things go wrong.
 */

const LIMITS = {
  dailyLimitMicrousd: 5_000_000,
  monthlyLimitMicrousd: 100_000_000,
  missionLimitMicrousd: 2_000_000,
};
const T0 = Date.UTC(2026, 5, 15, 15, 0, 0); // 11:00 in America/New_York (EDT)
const TTL = 60_000;

async function enabledLedger(ttlMs: number = TTL) {
  const ledger = new BudgetLedger(LIMITS, { reservationTtlMs: ttlMs });
  await ledger.setDispatchEnabled("user_1", true, "user_1", "test setup", T0);
  return ledger;
}

function reserveInput(overrides: Record<string, unknown> = {}) {
  return {
    userId: "user_1",
    operationId: "op_x",
    attemptNo: 1,
    quoteMicrousd: 1,
    pricingVersion: "v1",
    now: T0,
    ...overrides,
  } as Parameters<BudgetLedger["reserve"]>[0];
}

async function dailyBucket(ledger: BudgetLedger) {
  const buckets = await ledger.bucketSnapshot("user_1", null, T0);
  return buckets.find((b) => b.scope === "DAILY")!;
}

describe("expired reservations", () => {
  it("a stale HELD reservation becomes UNCERTAIN and keeps holding funds until reconciled", async () => {
    const ledger = await enabledLedger();
    const control = await ledger.getControl("user_1");
    const r = await ledger.reserve(
      reserveInput({ operationId: "op_exp", quoteMicrousd: 200_000, expectedEpoch: control.controlEpoch }),
    );
    expect(r.expiresAt).toBe(T0 + TTL);
    expect(await ledger.expireStaleReservations(T0 + TTL - 1)).toEqual([]);
    const expired = await ledger.expireStaleReservations(T0 + TTL);
    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({ id: r.id, status: "UNCERTAIN" });
    // Expiry is not proof of non-charge: the money stays held.
    expect((await dailyBucket(ledger)).reservedMicrousd).toBe(200_000);
    // The sweep is idempotent — nothing transitions twice.
    expect(await ledger.expireStaleReservations(T0 + TTL + 1)).toEqual([]);
    // Reconciliation can still settle the expired hold with the real cost.
    const settled = await ledger.settle({
      reservationId: r.id,
      actualMicrousd: 180_000,
      accuracy: "REPORTED",
      eventKey: "settle:op_exp:1",
      now: T0 + TTL + 2,
    });
    expect(settled.reservation.status).toBe("SETTLED");
    const daily = await dailyBucket(ledger);
    expect(daily.reservedMicrousd).toBe(0);
    expect(daily.spentMicrousd).toBe(180_000);
  });
});

describe("duplicate reservations and confirmations", () => {
  it("a second live reservation for the same operation attempt is blocked", async () => {
    const ledger = await enabledLedger();
    const control = await ledger.getControl("user_1");
    await ledger.reserve(
      reserveInput({ operationId: "op_dup", quoteMicrousd: 100_000, expectedEpoch: control.controlEpoch }),
    );
    await expect(
      ledger.reserve(
        reserveInput({ operationId: "op_dup", quoteMicrousd: 100_000, expectedEpoch: control.controlEpoch }),
      ),
    ).rejects.toMatchObject({ code: "DUPLICATE_RESERVATION" });
    expect((await dailyBucket(ledger)).reservedMicrousd).toBe(100_000);
  });

  it("a RELEASED reservation does not block a legitimate retry of the attempt", async () => {
    const ledger = await enabledLedger();
    const control = await ledger.getControl("user_1");
    const r = await ledger.reserve(
      reserveInput({ operationId: "op_retry", quoteMicrousd: 100_000, expectedEpoch: control.controlEpoch }),
    );
    await ledger.release({ reservationId: r.id, provenNotCharged: true, now: T0 + 1 });
    const again = await ledger.reserve(
      reserveInput({ operationId: "op_retry", quoteMicrousd: 100_000, expectedEpoch: control.controlEpoch, now: T0 + 2 }),
    );
    expect(again.status).toBe("HELD");
    expect(again.id).not.toBe(r.id);
  });

  it("a second confirmation with a different event key is rejected; the ledger records one charge", async () => {
    const ledger = await enabledLedger();
    const control = await ledger.getControl("user_1");
    const r = await ledger.reserve(
      reserveInput({ operationId: "op_conf", quoteMicrousd: 100_000, expectedEpoch: control.controlEpoch }),
    );
    await ledger.settle({
      reservationId: r.id, actualMicrousd: 90_000, accuracy: "REPORTED",
      eventKey: "settle:op_conf:1", now: T0 + 1,
    });
    await expect(
      ledger.settle({
        reservationId: r.id, actualMicrousd: 90_000, accuracy: "REPORTED",
        eventKey: "settle:op_conf:1:replay", now: T0 + 2,
      }),
    ).rejects.toMatchObject({ code: "RESERVATION_NOT_HELD" });
    expect(await ledger.ledgerEntries("user_1")).toHaveLength(1);
    expect((await dailyBucket(ledger)).spentMicrousd).toBe(90_000);
  });
});

describe("UNCERTAIN recovery by operation id", () => {
  it("an UNCERTAIN hold is located by operation id and released only with proof", async () => {
    const ledger = await enabledLedger();
    const control = await ledger.getControl("user_1");
    const r = await ledger.reserve(
      reserveInput({ operationId: "op_rec", quoteMicrousd: 200_000, expectedEpoch: control.controlEpoch }),
    );
    await expect(
      ledger.release({ reservationId: r.id, provenNotCharged: false, now: T0 + 1 }),
    ).rejects.toMatchObject({ code: "RELEASE_UNPROVEN" });

    const found = await ledger.findByOperation("user_1", "op_rec");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: r.id, status: "UNCERTAIN" });

    await expect(
      ledger.reconcileByOperation({
        userId: "user_1", operationId: "op_rec", attemptNo: 1,
        resolution: { type: "RELEASE", provenNotCharged: false }, now: T0 + 2,
      }),
    ).rejects.toMatchObject({ code: "RELEASE_UNPROVEN" });
    expect((await ledger.getReservation(r.id))?.status).toBe("UNCERTAIN");
    expect((await dailyBucket(ledger)).reservedMicrousd).toBe(200_000);

    const resolved = await ledger.reconcileByOperation({
      userId: "user_1", operationId: "op_rec", attemptNo: 1,
      resolution: { type: "RELEASE", provenNotCharged: true }, now: T0 + 3,
    });
    expect(resolved.reservation.status).toBe("RELEASED");
    expect((await dailyBucket(ledger)).reservedMicrousd).toBe(0);
  });

  it("an UNCERTAIN hold reconciles by operation id with the real cost; replays stay idempotent", async () => {
    const ledger = await enabledLedger();
    const control = await ledger.getControl("user_1");
    const r = await ledger.reserve(
      reserveInput({ operationId: "op_rec2", quoteMicrousd: 200_000, expectedEpoch: control.controlEpoch }),
    );
    await expect(
      ledger.release({ reservationId: r.id, provenNotCharged: false, now: T0 + 1 }),
    ).rejects.toMatchObject({ code: "RELEASE_UNPROVEN" });

    const settled = await ledger.reconcileByOperation({
      userId: "user_1", operationId: "op_rec2", attemptNo: 1,
      resolution: { type: "SETTLE", actualMicrousd: 150_000, accuracy: "VERIFIED", eventKey: "settle:op_rec2:1" },
      now: T0 + 2,
    });
    expect(settled).toMatchObject({ duplicate: false });
    expect(settled.reservation.status).toBe("SETTLED");

    const replay = await ledger.reconcileByOperation({
      userId: "user_1", operationId: "op_rec2", attemptNo: 1,
      resolution: { type: "SETTLE", actualMicrousd: 150_000, accuracy: "VERIFIED", eventKey: "settle:op_rec2:1" },
      now: T0 + 3,
    });
    expect(replay.duplicate).toBe(true);
    expect(await ledger.ledgerEntries("user_1")).toHaveLength(1);

    await expect(
      ledger.reconcileByOperation({
        userId: "user_1", operationId: "op_rec2", attemptNo: 1,
        resolution: { type: "SETTLE", actualMicrousd: 150_000, accuracy: "VERIFIED", eventKey: "settle:op_rec2:other" },
        now: T0 + 4,
      }),
    ).rejects.toMatchObject({ code: "RESERVATION_NOT_HELD" });

    await expect(
      ledger.reconcileByOperation({
        userId: "user_1", operationId: "op_missing", attemptNo: 1,
        resolution: { type: "RELEASE", provenNotCharged: true }, now: T0 + 5,
      }),
    ).rejects.toMatchObject({ code: "RESERVATION_NOT_FOUND" });
  });
});

describe("kill switch during a mission", () => {
  it("flipping the switch mid-flight blocks new holds, never erases the in-flight cost", async () => {
    const ledger = await enabledLedger();
    const control = await ledger.getControl("user_1");
    const inFlight = await ledger.reserve(
      reserveInput({ operationId: "op_fly", quoteMicrousd: 300_000, expectedEpoch: control.controlEpoch }),
    );
    // Kill switch flips while the dispatch is in flight.
    await ledger.setDispatchEnabled("user_1", false, "user_1", "incident", T0 + 1);
    await expect(
      ledger.reserve(reserveInput({ operationId: "op_new", now: T0 + 2 })),
    ).rejects.toMatchObject({ code: "DISPATCH_DISABLED" });
    // The in-flight reservation still settles: the money was really spent
    // and the ledger must record it, switch or no switch.
    const settled = await ledger.settle({
      reservationId: inFlight.id, actualMicrousd: 290_000, accuracy: "REPORTED",
      eventKey: "settle:op_fly:1", now: T0 + 3,
    });
    expect(settled.reservation.status).toBe("SETTLED");
    expect((await dailyBucket(ledger)).spentMicrousd).toBe(290_000);
    // Re-enabling bumps the epoch again; pre-kill authorizations are stale.
    await ledger.setDispatchEnabled("user_1", true, "user_1", "incident over", T0 + 4);
    await expect(
      ledger.reserve(reserveInput({ operationId: "op_stale", expectedEpoch: control.controlEpoch, now: T0 + 5 })),
    ).rejects.toMatchObject({ code: "EPOCH_STALE" });
    const fresh = await ledger.getControl("user_1");
    const ok = await ledger.reserve(
      reserveInput({ operationId: "op_fresh", expectedEpoch: fresh.controlEpoch, now: T0 + 6 }),
    );
    expect(ok.status).toBe("HELD");
  });

  it("a kill switch flip between journal intent and dispatch aborts before any effect", async () => {
    const ledger = await enabledLedger();
    class KillOnIntentJournal extends InMemoryJournal {
      override async appendIntent(
        input: Parameters<InMemoryJournal["appendIntent"]>[0],
      ) {
        const entry = await super.appendIntent(input);
        await ledger.setDispatchEnabled("user_1", false, "user_1", "kill during dispatch", T0 + 1);
        return entry;
      }
    }
    const journal = new KillOnIntentJournal();
    let performed = false;
    await expect(
      executeWithControls({ ledger, journal }, {
        userId: "user_1",
        operationId: "op_kill",
        attemptNo: 1,
        quoteMicrousd: 10_000,
        pricingVersion: "v1",
        now: T0,
        perform: async () => {
          performed = true;
          return { status: "CONFIRMED" as const, actualMicrousd: 10_000 };
        },
      }),
    ).rejects.toMatchObject({ code: "EPOCH_STALE" });
    expect(performed).toBe(false);
    const reservations = await ledger.findByOperation("user_1", "op_kill");
    expect(reservations).toHaveLength(1);
    expect(reservations[0]?.status).toBe("RELEASED");
    expect((await dailyBucket(ledger)).reservedMicrousd).toBe(0);
  });
});

describe("accounting input and replay integrity",()=>{
  it.each([NaN,Infinity,-1,Number.MAX_SAFE_INTEGER+1])("rejects an unsafe amount %s without a new hold",async amount=>{
    const ledger=await enabledLedger();
    await expect(ledger.reserve(reserveInput({quoteMicrousd:amount}))).rejects.toMatchObject({code:"INVALID_AMOUNT"});
    expect((await dailyBucket(ledger)).reservedMicrousd).toBe(0);
  });
  it("refuses settlement event reuse for another hold or changed receipt",async()=>{
    const ledger=await enabledLedger();
    const a=await ledger.reserve(reserveInput({operationId:"first",quoteMicrousd:100}));
    const b=await ledger.reserve(reserveInput({operationId:"second",quoteMicrousd:100}));
    const receipt={reservationId:a.id,actualMicrousd:80,accuracy:"VERIFIED" as const,eventKey:"fixture-event",now:T0+1};
    expect((await ledger.settle(receipt)).duplicate).toBe(false);
    expect((await ledger.settle(receipt)).duplicate).toBe(true);
    await expect(ledger.settle({...receipt,reservationId:b.id})).rejects.toMatchObject({code:"INVALID_AMOUNT"});
    await expect(ledger.settle({...receipt,actualMicrousd:81})).rejects.toMatchObject({code:"INVALID_AMOUNT"});
    expect((await ledger.getReservation(b.id))?.status).toBe("HELD");
    expect(await ledger.ledgerEntries("user_1")).toHaveLength(1);
  });
});
