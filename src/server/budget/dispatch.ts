import type { DurableJournal } from "../journal/journal.js";
import { BudgetError, type BudgetLedger } from "./ledger.js";

/**
 * Dispatch protocol (Blueprint 1.0, cap. 20.6.4), in the mandated order:
 *   1. reserve in the ledger (kill switch + epoch + budget, no open
 *      transaction during network);
 *   2. write the durable journal INTENT — if the journal cannot confirm,
 *      the dispatch MUST NOT happen;
 *   3. revalidate epoch immediately before the external call;
 *   4. dispatch;
 *   5. persist the journal RECEIPT;
 *   6. settle the reservation with the reported cost.
 * If the process dies between 4 and 5, the intent remains and recovery
 * reconciles by operation id — the effect is never blindly repeated.
 */

export type DispatchOutcome =
  | { status: "CONFIRMED"; actualMicrousd: number }
  | { status: "NOT_EXECUTED"; proof: string }
  | { status: "UNCERTAIN"; detail: string };

export interface DispatchRequest {
  userId: string;
  operationId: string;
  attemptNo: number;
  quoteMicrousd: number;
  pricingVersion: string | null;
  rootTaskId?: string | null;
  now: number;
  /** The actual external call. In Fase 01 this is only ever a test fake. */
  perform: () => Promise<DispatchOutcome>;
}

export async function executeWithControls(
  deps: { ledger: BudgetLedger; journal: DurableJournal },
  req: DispatchRequest,
): Promise<{ outcome: DispatchOutcome; reservationId: string }> {
  const { ledger, journal } = deps;
  const control = await ledger.getControl(req.userId);

  // 1. Reserve (validates kill switch, epoch and budget atomically).
  const reservation = await ledger.reserve({
    userId: req.userId,
    operationId: req.operationId,
    attemptNo: req.attemptNo,
    quoteMicrousd: req.quoteMicrousd,
    pricingVersion: req.pricingVersion,
    rootTaskId: req.rootTaskId ?? null,
    expectedEpoch: control.controlEpoch,
    now: req.now,
  });

  // 2. Durable intent BEFORE any effect. Journal failure blocks dispatch.
  try {
    await journal.appendIntent({
      operationId: req.operationId,
      attemptNo: req.attemptNo,
      maxCostMicrousd: reservation.amountMicrousd,
      recordedAt: req.now,
      metadata: { reservationId: reservation.id },
    });
  } catch (err) {
    // Nothing was dispatched; the hold can be released with proof.
    await ledger.release({
      reservationId: reservation.id,
      provenNotCharged: true,
      now: req.now,
    });
    throw err;
  }

  // 3. Revalidate the epoch right before the external call.
  const controlNow = await ledger.getControl(req.userId);
  if (!controlNow.dispatchEnabled || controlNow.controlEpoch !== reservation.controlEpoch) {
    await ledger.release({
      reservationId: reservation.id,
      provenNotCharged: true,
      now: req.now,
    });
    throw new BudgetError(
      "EPOCH_STALE",
      "kill switch changed after reservation; dispatch aborted before any effect",
    );
  }

  // 4. Dispatch.
  let outcome: DispatchOutcome;
  try {
    outcome = await req.perform();
  } catch (err) {
    outcome = {
      status: "UNCERTAIN",
      detail: err instanceof Error ? err.message : "dispatch threw",
    };
  }

  // 5+6. Receipt + settlement/release per outcome.
  if (outcome.status === "CONFIRMED") {
    await journal.appendReceipt({
      operationId: req.operationId,
      attemptNo: req.attemptNo,
      state: "CONFIRMED",
      recordedAt: req.now,
      metadata: { reservationId: reservation.id },
    });
    await ledger.settle({
      reservationId: reservation.id,
      actualMicrousd: outcome.actualMicrousd,
      accuracy: "REPORTED",
      eventKey: `settle:${req.operationId}:${req.attemptNo}`,
      now: req.now,
    });
  } else if (outcome.status === "NOT_EXECUTED") {
    await journal.appendReceipt({
      operationId: req.operationId,
      attemptNo: req.attemptNo,
      state: "CONFIRMED",
      recordedAt: req.now,
      metadata: { reservationId: reservation.id, notExecutedProof: outcome.proof },
    });
    await ledger.release({
      reservationId: reservation.id,
      provenNotCharged: true,
      now: req.now,
    });
  } else {
    await journal.appendReceipt({
      operationId: req.operationId,
      attemptNo: req.attemptNo,
      state: "UNCERTAIN",
      recordedAt: req.now,
      metadata: { reservationId: reservation.id, detail: outcome.detail },
    });
    // Funds stay HELD: release() without proof moves the reservation to
    // UNCERTAIN; reconciliation resolves it later. The BudgetError is the
    // expected signal of that transition, not a failure of this protocol.
    await ledger
      .release({ reservationId: reservation.id, provenNotCharged: false, now: req.now })
      .catch((e: unknown) => {
        if (!(e instanceof BudgetError && e.code === "RELEASE_UNPROVEN")) throw e;
      });
  }
  return { outcome, reservationId: reservation.id };
}
