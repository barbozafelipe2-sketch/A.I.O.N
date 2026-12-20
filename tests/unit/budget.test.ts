import { describe, expect, it } from "vitest";
import { BudgetError, BudgetLedger, quoteMicrousd } from "@server/budget/ledger.js";
import { executeWithControls } from "@server/budget/dispatch.js";
import { InMemoryJournal } from "@server/journal/journal.js";

const LIMITS = {
  dailyLimitMicrousd: 5_000_000,
  monthlyLimitMicrousd: 100_000_000,
  missionLimitMicrousd: 2_000_000,
};
const T0 = Date.UTC(2026, 5, 15, 15, 0, 0); // 11:00 in America/New_York (EDT)

async function enabledLedger() {
  const ledger = new BudgetLedger(LIMITS);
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

describe("quoteMicrousd", () => {
  it("rounds fractional micro-USD up and rejects negatives/NaN", () => {
    expect(quoteMicrousd(100.1)).toBe(101);
    expect(quoteMicrousd(100)).toBe(100);
    expect(() => quoteMicrousd(-1)).toThrow(BudgetError);
    expect(() => quoteMicrousd(Number.NaN)).toThrow(BudgetError);
  });
});

describe("BudgetLedger (F01-T08)", () => {
  it("dispatch is DISABLED by default (safe default)", async () => {
    const ledger = new BudgetLedger(LIMITS);
    const control = await ledger.getControl("user_1");
    expect(control.dispatchEnabled).toBe(false);
    await expect(
      ledger.reserve(reserveInput({ expectedEpoch: control.controlEpoch })),
    ).rejects.toMatchObject({ code: "DISPATCH_DISABLED" });
  });

  it("kill switch blocks new reserves and bumps the epoch", async () => {
    const ledger = await enabledLedger();
    const before = await ledger.getControl("user_1");
    await ledger.setDispatchEnabled("user_1", false, "user_1", "stop", T0 + 1);
    const after = await ledger.getControl("user_1");
    expect(after.controlEpoch).toBe(before.controlEpoch + 1);
    await expect(
      ledger.reserve(reserveInput({ expectedEpoch: after.controlEpoch, now: T0 + 2 })),
    ).rejects.toMatchObject({ code: "DISPATCH_DISABLED" });
  });

  it("stale epoch is rejected even while enabled", async () => {
    const ledger = await enabledLedger();
    await expect(
      ledger.reserve(reserveInput({ expectedEpoch: 999 })),
    ).rejects.toMatchObject({ code: "EPOCH_STALE" });
  });

  it("a paid dispatch without a verifiable pricing version is blocked", async () => {
    const ledger = await enabledLedger();
    await expect(
      ledger.reserve(reserveInput({ pricingVersion: null })),
    ).rejects.toMatchObject({ code: "PRICING_UNVERIFIED" });
  });

  it("accounting-only reserves above every threshold, still settles once and honors the stop switch", async () => {
    const ledger = new BudgetLedger({...LIMITS,enforceLimits:false});
    await ledger.setDispatchEnabled("user_1",true,"user_1","test setup",T0);
    const hold = await ledger.reserve(reserveInput({quoteMicrousd:101_000_000,rootTaskId:"mission"}));
    const receipt={reservationId:hold.id,actualMicrousd:102_000_000,accuracy:"VERIFIED" as const,eventKey:"uncapped",now:T0+1};
    expect(await ledger.settle(receipt)).toMatchObject({overrun:true,duplicate:false});
    expect(await ledger.settle(receipt)).toMatchObject({overrun:true,duplicate:true});
    expect((await ledger.bucketSnapshot("user_1","mission",T0)).map(b=>[b.spentMicrousd,b.reservedMicrousd])).toEqual([[102_000_000,0],[102_000_000,0],[102_000_000,0]]);
    await ledger.setDispatchEnabled("user_1",false,"user_1","stop",T0+2);
    await expect(ledger.reserve(reserveInput({operationId:"other"}))).rejects.toMatchObject({code:"DISPATCH_DISABLED"});
  });

  it("20 concurrent reserves never exceed the daily cap", async () => {
    const ledger = await enabledLedger();
    const control = await ledger.getControl("user_1");
    const attempts = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        ledger.reserve(
          reserveInput({
            operationId: `op_${i}`,
            quoteMicrousd: 300_000,
            expectedEpoch: control.controlEpoch,
          }),
        ),
      ),
    );
    const okCount = attempts.filter((a) => a.status === "fulfilled").length;
    expect(okCount).toBe(16); // floor(5_000_000 / 300_000)
    const buckets = await ledger.bucketSnapshot("user_1", null, T0);
    const daily = buckets.find((b) => b.scope === "DAILY")!;
    expect(daily.reservedMicrousd).toBe(16 * 300_000);
    expect(daily.reservedMicrousd + daily.spentMicrousd).toBeLessThanOrEqual(5_000_000);
  });

  it("settle is idempotent by event key and records real cost incl. overrun", async () => {
    const ledger = await enabledLedger();
    const control = await ledger.getControl("user_1");
    const r = await ledger.reserve(
      reserveInput({
        operationId: "op_settle",
        quoteMicrousd: 100_000,
        expectedEpoch: control.controlEpoch,
      }),
    );
    const first = await ledger.settle({
      reservationId: r.id, actualMicrousd: 130_000, accuracy: "REPORTED",
      eventKey: "settle:op_settle:1", now: T0 + 1,
    });
    expect(first.overrun).toBe(true);
    expect(first.duplicate).toBe(false);
    const second = await ledger.settle({
      reservationId: r.id, actualMicrousd: 130_000, accuracy: "REPORTED",
      eventKey: "settle:op_settle:1", now: T0 + 2,
    });
    expect(second.duplicate).toBe(true);
    expect(await ledger.ledgerEntries("user_1")).toHaveLength(1);
    const buckets = await ledger.bucketSnapshot("user_1", null, T0);
    const daily = buckets.find((b) => b.scope === "DAILY")!;
    expect(daily.spentMicrousd).toBe(130_000);
    expect(daily.reservedMicrousd).toBe(0);
  });

  it("mission bucket is keyed by the root task and undone on settle", async () => {
    const ledger = await enabledLedger();
    const control = await ledger.getControl("user_1");
    const r = await ledger.reserve(
      reserveInput({
        operationId: "op_m",
        rootTaskId: "task-root-1",
        quoteMicrousd: 1_500_000,
        expectedEpoch: control.controlEpoch,
      }),
    );
    const during = await ledger.bucketSnapshot("user_1", "task-root-1", T0);
    expect(during.find((b) => b.scope === "MISSION")!.reservedMicrousd).toBe(1_500_000);
    await ledger.settle({
      reservationId: r.id, actualMicrousd: 1_400_000, accuracy: "REPORTED",
      eventKey: "settle:op_m:1", now: T0 + 1,
    });
    const after = await ledger.bucketSnapshot("user_1", "task-root-1", T0);
    const mission = after.find((b) => b.scope === "MISSION")!;
    expect(mission.reservedMicrousd).toBe(0);
    expect(mission.spentMicrousd).toBe(1_400_000);
  });

  it("release without proof keeps funds held as UNCERTAIN", async () => {
    const ledger = await enabledLedger();
    const control = await ledger.getControl("user_1");
    const r = await ledger.reserve(
      reserveInput({
        operationId: "op_u",
        quoteMicrousd: 200_000,
        expectedEpoch: control.controlEpoch,
      }),
    );
    await expect(
      ledger.release({ reservationId: r.id, provenNotCharged: false, now: T0 + 1 }),
    ).rejects.toMatchObject({ code: "RELEASE_UNPROVEN" });
    const reservation = await ledger.getReservation(r.id);
    expect(reservation?.status).toBe("UNCERTAIN");
    const buckets = await ledger.bucketSnapshot("user_1", null, T0);
    expect(buckets.find((b) => b.scope === "DAILY")!.reservedMicrousd).toBe(200_000);
  });
});

describe("executeWithControls (F01-T09: journal before dispatch)", () => {
  const baseReq = {
    userId: "user_1",
    attemptNo: 1,
    quoteMicrousd: 10_000,
    pricingVersion: "v1",
    now: T0,
  };

  it("a journal failure means the external action NEVER runs", async () => {
    const ledger = await enabledLedger();
    const journal = new InMemoryJournal();
    journal.failAppends = true;
    let performed = false;
    await expect(
      executeWithControls({ ledger, journal }, {
        ...baseReq,
        operationId: "op_j",
        perform: async () => {
          performed = true;
          return { status: "CONFIRMED" as const, actualMicrousd: 10_000 };
        },
      }),
    ).rejects.toThrow("journal unavailable");
    expect(performed).toBe(false);
    const buckets = await ledger.bucketSnapshot("user_1", null, T0);
    expect(buckets.find((b) => b.scope === "DAILY")!.reservedMicrousd).toBe(0);
  });

  it("CONFIRMED settles with the real cost; journal holds intent + receipt", async () => {
    const ledger = await enabledLedger();
    const journal = new InMemoryJournal();
    const { outcome } = await executeWithControls({ ledger, journal }, {
      ...baseReq,
      operationId: "op_ok",
      perform: async () => ({ status: "CONFIRMED" as const, actualMicrousd: 9_500 }),
    });
    expect(outcome.status).toBe("CONFIRMED");
    const entries = await journal.listSince(0);
    expect(entries.map((e) => e.kind)).toEqual(["INTENT", "RECEIPT"]);
    const buckets = await ledger.bucketSnapshot("user_1", null, T0);
    expect(buckets.find((b) => b.scope === "DAILY")!.spentMicrousd).toBe(9_500);
  });

  it("UNCERTAIN outcome keeps the reservation held for reconciliation", async () => {
    const ledger = await enabledLedger();
    const journal = new InMemoryJournal();
    const { outcome, reservationId } = await executeWithControls({ ledger, journal }, {
      ...baseReq,
      operationId: "op_unc",
      perform: async () => ({ status: "UNCERTAIN" as const, detail: "timeout" }),
    });
    expect(outcome.status).toBe("UNCERTAIN");
    const reservation = await ledger.getReservation(reservationId);
    expect(reservation?.status).toBe("UNCERTAIN");
  });

  it("a throwing perform() is treated as UNCERTAIN, never retried blindly", async () => {
    const ledger = await enabledLedger();
    const journal = new InMemoryJournal();
    const { outcome, reservationId } = await executeWithControls({ ledger, journal }, {
      ...baseReq,
      operationId: "op_throw",
      perform: async () => {
        throw new Error("network died mid-call");
      },
    });
    expect(outcome.status).toBe("UNCERTAIN");
    expect((await ledger.getReservation(reservationId))?.status).toBe("UNCERTAIN");
  });

  it("NOT_EXECUTED releases the reservation with proof", async () => {
    const ledger = await enabledLedger();
    const journal = new InMemoryJournal();
    const { outcome, reservationId } = await executeWithControls({ ledger, journal }, {
      ...baseReq,
      operationId: "op_ne",
      perform: async () => ({ status: "NOT_EXECUTED" as const, proof: "provider 4xx pre-charge" }),
    });
    expect(outcome.status).toBe("NOT_EXECUTED");
    const reservation = await ledger.getReservation(reservationId);
    expect(reservation?.status).toBe("RELEASED");
  });
});
