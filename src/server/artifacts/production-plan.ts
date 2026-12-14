const STAGES = ["DRAFT_MANIFEST", "GENERATING", "REVIEW", "CONSOLIDATION", "FINAL_MANIFEST"] as const;
type Stage = typeof STAGES[number];
const HASH = /^[a-f0-9]{64}$/;
const KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const validKey = (key: string) => typeof key === "string" && key.length <= 64 && KEY.test(key);

export type ProductionStep = Readonly<{
  stepKey: string;
  stage: Stage;
  inputHash: string;
  produces: readonly string[];
}>;

export type ProductionReceipt = Readonly<{
  productionId: string;
  stepKey: string;
  inputHash: string;
  previousOutputHash: string | null;
  outputHash: string;
}>;

type CompletedStep = Readonly<{ stepKey: string; outputHash: string }>;
type Decision =
  | { status: "INVALID"; reason: "PLAN_INVALID" | "RECEIPT_LIMIT_EXCEEDED"; next: null }
  | { status: "BLOCKED"; stepKey: string; outputHashes: readonly string[]; completed: readonly CompletedStep[]; next: null }
  | { status: "READY"; completed: readonly CompletedStep[]; next: Readonly<{
      step: ProductionStep; previousOutputHash: string | null;
    }> }
  | { status: "DONE"; completed: readonly CompletedStep[]; next: null };

/** Pure projection over already verified, owner-scoped persisted receipts.
 * This module cannot authenticate receipts, dispatch work or publish files. */
export function planProduction(
  productionId: string,
  steps: readonly ProductionStep[],
  receipts: readonly ProductionReceipt[],
): Decision {
  if (!validKey(productionId) || steps.length < 1 || steps.length > 128) {
    return { status: "INVALID", reason: "PLAN_INVALID", next: null };
  }
  const byStep = new Map<string, ProductionStep>();
  let stage = -1;
  for (const step of steps) {
    const stageIndex = STAGES.indexOf(step.stage);
    if (!validKey(step.stepKey) || byStep.has(step.stepKey) || stageIndex < 0 || stageIndex < stage ||
        !HASH.test(step.inputHash) || step.produces.length > 32 || !step.produces.every(validKey)) {
      return { status: "INVALID", reason: "PLAN_INVALID", next: null };
    }
    byStep.set(step.stepKey, step);
    stage = stageIndex;
  }
  if (receipts.length > 1024) return { status: "INVALID", reason: "RECEIPT_LIMIT_EXCEEDED", next: null };

  // Index only receipts for the current production and current version of
  // each step. The previous hash ties each receipt to the verified prefix.
  const outputByPair = new Map<string, Set<string>>();
  const pairKey = (key: string, previous: string | null) => JSON.stringify([key, previous]);
  for (const receipt of receipts) {
    const planned = byStep.get(receipt.stepKey);
    if (receipt.productionId !== productionId || !planned || planned.inputHash !== receipt.inputHash ||
        !HASH.test(receipt.outputHash) || (receipt.previousOutputHash !== null && !HASH.test(receipt.previousOutputHash))) continue;
    const pair = pairKey(receipt.stepKey, receipt.previousOutputHash);
    const outputs = outputByPair.get(pair) ?? new Set<string>();
    outputs.add(receipt.outputHash);
    outputByPair.set(pair, outputs);
  }
  const completed: CompletedStep[] = [];
  let previousOutputHash: string | null = null;
  for (const step of steps) {
    const hashes = outputByPair.get(pairKey(step.stepKey, previousOutputHash));
    if (!hashes?.size) return { status: "READY", completed, next: { step, previousOutputHash } };
    if (hashes.size > 1) return { status: "BLOCKED", stepKey: step.stepKey, outputHashes: [...hashes].sort(), completed, next: null };
    previousOutputHash = hashes.values().next().value!;
    completed.push({ stepKey: step.stepKey, outputHash: previousOutputHash });
  }
  return { status: "DONE", completed, next: null };
}
