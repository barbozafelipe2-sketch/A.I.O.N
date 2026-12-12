import { executeWithControls, type DispatchOutcome } from "../budget/dispatch.js";
import type { BudgetLedger } from "../budget/ledger.js";
import type { DurableJournal } from "../journal/journal.js";
import { requireActivePrincipal, requireResourceOwner, type SessionPrincipal } from "../security/authorize.js";

type CostFixture = "CONFIRMED_COST" | "UNKNOWN_COST";
type ControlledResult = { kind: "RECORDED"; outcome: DispatchOutcome; reservationId: string } |
  { kind: "RECONCILE_ONLY" };

// Isolated proof using existing budget/authorization/journal contracts. The supplied
// ledger and journal are test adapters, not a cross-process uniqueness guarantee.
export function createLocalOperationPolicy(deps: { ledger: BudgetLedger; journal: DurableJournal }) {
  const active = new Set<string>();
  return async function run(input: {
    principal: SessionPrincipal | null;
    operation: { userId: string; id: string };
    fixture: CostFixture;
    now: number;
  }): Promise<ControlledResult> {
    const principal = requireActivePrincipal(input.principal);
    const operation = requireResourceOwner(principal, input.operation);
    if (!/^fixture-[a-z0-9-]{1,64}$/.test(operation.id) ||
        (input.fixture !== "CONFIRMED_COST" && input.fixture !== "UNKNOWN_COST")) {
      throw new Error("LOCAL_FIXTURE_ONLY");
    }
    const operationId = JSON.stringify([principal.userId, operation.id]);
    if (active.has(operationId)) return { kind: "RECONCILE_ONLY" };
    active.add(operationId);
    try {
      // This probe never starts a second attempt. Even an INTENT without a
      // receipt might represent work performed just before an interruption.
      if (await deps.journal.getIntent(operationId, 1)) return { kind: "RECONCILE_ONLY" };
      const result = await executeWithControls(deps, {
        userId: principal.userId, operationId, attemptNo: 1, quoteMicrousd: 100,
        pricingVersion: "fixture-only", now: input.now,
        perform: async () => input.fixture === "CONFIRMED_COST"
          ? { status: "CONFIRMED", actualMicrousd: 35 }
          : { status: "UNCERTAIN", detail: "simulated missing receipt" },
      });
      return { kind: "RECORDED", ...result };
    } finally {
      active.delete(operationId);
    }
  };
}
