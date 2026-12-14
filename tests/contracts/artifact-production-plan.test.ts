import { describe, expect, it } from "vitest";
import { planProduction, type ProductionReceipt, type ProductionStep } from "../../src/server/artifacts/production-plan.js";

const hash = (digit: string) => digit.repeat(64);
const id = "synthetic-production";
const steps: readonly ProductionStep[] = [
  { stepKey: "draft", stage: "DRAFT_MANIFEST", inputHash: hash("a"), produces: [] },
  { stepKey: "render", stage: "GENERATING", inputHash: hash("b"), produces: ["report"] },
  { stepKey: "review", stage: "REVIEW", inputHash: hash("c"), produces: [] },
  { stepKey: "final", stage: "FINAL_MANIFEST", inputHash: hash("d"), produces: ["final-report"] },
];
const receipts = steps.map((step, index): ProductionReceipt => ({
  productionId: id,
  stepKey: step.stepKey,
  inputHash: step.inputHash,
  previousOutputHash: index ? hash(String(index)) : null,
  outputHash: hash(String(index + 1)),
}));

describe("production receipt planning", () => {
  it("returns the first missing step, and resumes its contiguous prefix exactly once", () => {
    expect(planProduction(id, steps, [])).toMatchObject({ status: "READY", completed: [], next: {step: steps[0]} });
    const result = planProduction(id, steps, [receipts[0]!, receipts[0]!, receipts[1]!]);
    expect(result).toMatchObject({
      status: "READY", completed: [{ stepKey: "draft" }, { stepKey: "render" }],
      next: { step: steps[2], previousOutputHash: hash("2") },
    });
    expect(planProduction(id, steps, receipts)).toMatchObject({ status: "DONE", next: null });
  });

  it("does not advance past conflicting writes for the same verified prefix", () => {
    expect(planProduction(id, steps, [...receipts, { ...receipts[1]!, outputHash: hash("f") }])).toMatchObject({
      status: "BLOCKED", stepKey: "render", outputHashes: [hash("2"), hash("f")], next: null,
      completed: [{ stepKey: "draft" }],
    });
  });

  it("does not reuse a downstream receipt when its predecessor changes", () => {
    const next = planProduction(id, steps, [{ ...receipts[0]!, outputHash: hash("f") }, ...receipts.slice(1)]);
    expect(next).toMatchObject({ status: "READY", next: { step: steps[1], previousOutputHash: hash("f") } });
  });

  it("ignores receipts for another production or an earlier input; rejects invalid plans", () => {
    const irrelevant = [{ ...receipts[0]!, productionId: "another-project" }, { ...receipts[0]!, inputHash: hash("e") }];
    expect(planProduction(id, steps, irrelevant)).toMatchObject({ status: "READY", completed: [], next: { step: steps[0] } });
    expect(planProduction(id, [steps[0]!, steps[0]!], [])).toEqual({ status: "INVALID", reason: "PLAN_INVALID", next: null });
    expect(planProduction(id, [steps[1]!, steps[0]!], [])).toEqual({ status: "INVALID", reason: "PLAN_INVALID", next: null });
  });
});
