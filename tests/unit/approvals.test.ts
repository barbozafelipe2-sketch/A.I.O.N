import { describe, expect, it } from "vitest";
import {
  APPROVAL_TTL_MS,
  ApprovalError,
  InMemoryApprovalStore,
  consumeDispatch,
  createApproval,
  decideApproval,
  paramsHash,
} from "@server/security/approvals.js";

const T0 = 1_700_000_000_000;
const PARAMS = { tool: "drive.create", folder: "root", name: "report" };

function createInput(overrides: Record<string, unknown> = {}) {
  return {
    userId: "user_1",
    taskId: "task_1",
    operationId: "op_1",
    toolId: "drive.create",
    toolVersion: 1,
    resource: "drive:root",
    action: "create-file",
    params: PARAMS,
    maxCostMicrousd: 0,
    maxDispatches: 1,
    now: T0,
    ...overrides,
  };
}

async function approvedStore(overrides: Record<string, unknown> = {}) {
  const store = new InMemoryApprovalStore();
  const created = await createApproval(store, createInput(overrides));
  await decideApproval(store, {
    approvalId: created.approval.id,
    userId: "user_1",
    decision: "approve",
    nonce: created.nonce,
    expectedVersion: 1,
    now: T0 + 1000,
  });
  return { store, created };
}

describe("approvals (F01-T07)", () => {
  it("params hash is canonical: key order does not matter", () => {
    expect(paramsHash({ b: 1, a: { d: 2, c: 3 } })).toBe(
      paramsHash({ a: { c: 3, d: 2 }, b: 1 }),
    );
  });

  it("decision is owner-only, version-checked and single-use", async () => {
    const store = new InMemoryApprovalStore();
    const created = await createApproval(store, createInput());
    await expect(
      decideApproval(store, {
        approvalId: created.approval.id,
        userId: "user_2",
        decision: "approve",
        nonce: created.nonce,
        expectedVersion: 1,
        now: T0,
      }),
    ).rejects.toBeInstanceOf(ApprovalError);
    await expect(
      decideApproval(store, {
        approvalId: created.approval.id,
        userId: "user_1",
        decision: "approve",
        nonce: "wrong-nonce",
        expectedVersion: 1,
        now: T0,
      }),
    ).rejects.toMatchObject({ code: "NONCE_INVALID" });
    const decided = await decideApproval(store, {
      approvalId: created.approval.id,
      userId: "user_1",
      decision: "approve",
      nonce: created.nonce,
      expectedVersion: 1,
      now: T0,
    });
    expect(decided.status).toBe("APPROVED");
    // A decided approval can never be decided again.
    await expect(
      decideApproval(store, {
        approvalId: created.approval.id,
        userId: "user_1",
        decision: "approve",
        nonce: created.nonce,
        expectedVersion: 2,
        now: T0,
      }),
    ).rejects.toMatchObject({ code: "NOT_PENDING" });
  });

  it("an expired approval cannot be decided", async () => {
    const store = new InMemoryApprovalStore();
    const created = await createApproval(store, createInput());
    await expect(
      decideApproval(store, {
        approvalId: created.approval.id,
        userId: "user_1",
        decision: "approve",
        nonce: created.nonce,
        expectedVersion: 1,
        now: T0 + APPROVAL_TTL_MS + 1,
      }),
    ).rejects.toMatchObject({ code: "EXPIRED" });
  });

  it("consume revalidates params and blocks duplicate attempts", async () => {
    const { store, created } = await approvedStore();
    await expect(
      consumeDispatch(store, {
        approvalId: created.approval.id,
        userId: "user_1",
        operationId: "op_1",
        attemptNo: 1,
        params: { ...PARAMS, name: "tampered" },
        costMicrousd: 0,
        now: T0 + 2000,
      }),
    ).rejects.toMatchObject({ code: "PARAMS_CHANGED" });

    await consumeDispatch(store, {
      approvalId: created.approval.id,
      userId: "user_1",
      operationId: "op_1",
      attemptNo: 1,
      params: PARAMS,
      costMicrousd: 0,
      now: T0 + 2000,
    });
    // maxDispatches = 1 → approval is CONSUMED; any further consume is denied.
    await expect(
      consumeDispatch(store, {
        approvalId: created.approval.id,
        userId: "user_1",
        operationId: "op_1",
        attemptNo: 1,
        params: PARAMS,
        costMicrousd: 0,
        now: T0 + 3000,
      }),
    ).rejects.toMatchObject({ code: "NOT_APPROVED" });
  });

  it("duplicate (operation, attempt) is denied while dispatches remain", async () => {
    const { store, created } = await approvedStore({ maxDispatches: 4 });
    const input = {
      approvalId: created.approval.id,
      userId: "user_1",
      operationId: "op_1",
      attemptNo: 1,
      params: PARAMS,
      costMicrousd: 0,
      now: T0 + 2000,
    };
    await consumeDispatch(store, input);
    await expect(consumeDispatch(store, { ...input, now: T0 + 3000 })).rejects.toMatchObject({
      code: "DUPLICATE_DISPATCH",
    });
  });

  it("aggregate cost ceiling is enforced at consume time", async () => {
    const { store, created } = await approvedStore({
      operationId: "op_9",
      maxCostMicrousd: 150,
      maxDispatches: 4,
    });
    const base = {
      approvalId: created.approval.id,
      userId: "user_1",
      operationId: "op_9",
      params: PARAMS,
    };
    await consumeDispatch(store, { ...base, attemptNo: 1, costMicrousd: 100, now: T0 + 2000 });
    await expect(
      consumeDispatch(store, { ...base, attemptNo: 2, costMicrousd: 100, now: T0 + 3000 }),
    ).rejects.toMatchObject({ code: "COST_EXCEEDS_CEILING" });
  });
});
