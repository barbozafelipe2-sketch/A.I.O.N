import { createHash } from "node:crypto";
import { newOpaqueToken, sha256Hex } from "../auth/oidc.js";

/**
 * Effect approvals (Blueprint 1.0, cap. 20.6.3 / F01-03).
 *
 * An approval binds: user, task, operation, tool+version, resource, action,
 * a SHA-256 hash of canonicalized parameters, a cost ceiling, a single-use
 * nonce and an expiry. Changing any parameter invalidates the approval.
 * Dispatches consume the approval atomically; by default exactly one
 * dispatch is authorized (maxDispatches = 1, hard ceiling 4, each with its
 * own authorized cost — consumption never renews itself on failure).
 */

export const APPROVAL_TTL_MS = 15 * 60 * 1000; // proposta 20.6.3
export const PARAMS_SCHEMA_VERSION = 1;

export function canonicalizeParams(params: unknown): string {
  return JSON.stringify(sortValue(params));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function paramsHash(params: unknown): string {
  return createHash("sha256")
    .update(`v${PARAMS_SCHEMA_VERSION}:${canonicalizeParams(params)}`)
    .digest("hex");
}

export type ApprovalStatus =
  | "PENDING"
  | "APPROVED"
  | "DENIED"
  | "EXPIRED"
  | "CONSUMED"
  | "REVOKED";

export interface ApprovalRecord {
  id: string;
  userId: string;
  taskId: string;
  operationId: string | null;
  toolId: string;
  toolVersion: number;
  resource: string;
  action: string;
  paramsHash: string;
  maxCostMicrousd: number;
  maxDispatches: number;
  consumedDispatches: number;
  consumedCostMicrousd: number;
  nonceHash: string;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedBy: string | null;
  decidedAt: number | null;
  version: number;
}

export interface ApprovalDispatch {
  approvalId: string;
  operationId: string;
  attemptNo: number;
  authorizedCostMicrousd: number;
  createdAt: number;
}

export interface ApprovalStore {
  save(a: ApprovalRecord): Promise<void>;
  get(id: string): Promise<ApprovalRecord | null>;
  /** Store implementations must commit the revision and optional dispatch as one operation. */
  compareAndSet(expectedVersion: number, next: ApprovalRecord, dispatch?: ApprovalDispatch): Promise<boolean>;
  dispatches(approvalId: string): Promise<ApprovalDispatch[]>;
}

export class InMemoryApprovalStore implements ApprovalStore {
  private approvals = new Map<string, ApprovalRecord>();
  private dispatchLog: ApprovalDispatch[] = [];

  async save(a: ApprovalRecord): Promise<void> {
    this.approvals.set(a.id, { ...a });
  }
  async get(id: string): Promise<ApprovalRecord | null> {
    const a = this.approvals.get(id);
    return a ? { ...a } : null;
  }
  async compareAndSet(expectedVersion: number, next: ApprovalRecord, dispatch?: ApprovalDispatch): Promise<boolean> {
    const current = this.approvals.get(next.id);
    if (!current || current.version !== expectedVersion || next.version !== expectedVersion + 1) return false;
    if (dispatch && (dispatch.approvalId !== next.id || dispatch.operationId !== next.operationId ||
        this.dispatchLog.some(d => d.approvalId === dispatch.approvalId &&
          d.operationId === dispatch.operationId && d.attemptNo === dispatch.attemptNo))) return false;
    // No await between checking the revision and committing both changes.
    this.approvals.set(next.id, { ...next });
    if (dispatch) this.dispatchLog.push({ ...dispatch });
    return true;
  }
  async dispatches(approvalId: string): Promise<ApprovalDispatch[]> {
    return this.dispatchLog.filter((d) => d.approvalId === approvalId).map((d) => ({ ...d }));
  }
}

export class ApprovalError extends Error {
  constructor(
    public readonly code:
      | "NOT_FOUND"
      | "NOT_PENDING"
      | "EXPIRED"
      | "NONCE_INVALID"
      | "PARAMS_CHANGED"
      | "OPERATION_CHANGED"
      | "INVALID_APPROVAL_LIMIT"
      | "APPROVAL_CONFLICT"
      | "NOT_APPROVED"
      | "COST_EXCEEDS_CEILING"
      | "DISPATCHES_EXHAUSTED"
      | "DUPLICATE_DISPATCH",
    message: string,
  ) {
    super(message);
    this.name = "ApprovalError";
  }
}

function nonnegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export async function createApproval(
  store: ApprovalStore,
  input: {
    userId: string;
    taskId: string;
    operationId?: string | null;
    toolId: string;
    toolVersion: number;
    resource: string;
    action: string;
    params: unknown;
    maxCostMicrousd: number;
    maxDispatches?: number;
    now: number;
  },
): Promise<{ approval: ApprovalRecord; nonce: string }> {
  const maxDispatches = input.maxDispatches ?? 1;
  if (!Number.isSafeInteger(maxDispatches) || maxDispatches < 1 || maxDispatches > 4 ||
      !nonnegativeInteger(input.maxCostMicrousd) || !nonnegativeInteger(input.now) ||
      !Number.isSafeInteger(input.now + APPROVAL_TTL_MS)) {
    throw new ApprovalError("INVALID_APPROVAL_LIMIT", "approval limits or timestamp are invalid");
  }
  const nonce = newOpaqueToken(24);
  const approval: ApprovalRecord = {
    id: newOpaqueToken(16),
    userId: input.userId,
    taskId: input.taskId,
    operationId: input.operationId ?? null,
    toolId: input.toolId,
    toolVersion: input.toolVersion,
    resource: input.resource,
    action: input.action,
    paramsHash: paramsHash(input.params),
    maxCostMicrousd: input.maxCostMicrousd,
    maxDispatches,
    consumedDispatches: 0,
    consumedCostMicrousd: 0,
    nonceHash: sha256Hex(nonce),
    status: "PENDING",
    createdAt: input.now,
    expiresAt: input.now + APPROVAL_TTL_MS,
    decidedBy: null,
    decidedAt: null,
    version: 1,
  };
  await store.save(approval);
  return { approval, nonce };
}

/** Decision endpoint logic: only a live PENDING approval can be decided. */
export async function decideApproval(
  store: ApprovalStore,
  input: {
    approvalId: string;
    userId: string;
    decision: "approve" | "deny";
    nonce: string;
    expectedVersion: number;
    now: number;
  },
): Promise<ApprovalRecord> {
  const a = await store.get(input.approvalId);
  if (!a || a.userId !== input.userId) {
    throw new ApprovalError("NOT_FOUND", "approval not found");
  }
  if (a.version !== input.expectedVersion) {
    throw new ApprovalError("NOT_PENDING", "approval version conflict");
  }
  if (!nonnegativeInteger(input.now)) throw new ApprovalError("INVALID_APPROVAL_LIMIT", "decision timestamp is invalid");
  if (a.status !== "PENDING") {
    throw new ApprovalError("NOT_PENDING", `approval is ${a.status}`);
  }
  if (a.expiresAt <= input.now) {
    await store.compareAndSet(a.version, { ...a, status: "EXPIRED", version: a.version + 1 });
    throw new ApprovalError("EXPIRED", "approval expired before decision");
  }
  if (sha256Hex(input.nonce) !== a.nonceHash) {
    throw new ApprovalError("NONCE_INVALID", "decision nonce does not match");
  }
  const decided: ApprovalRecord = {
    ...a,
    status: input.decision === "approve" ? "APPROVED" : "DENIED",
    decidedBy: input.userId,
    decidedAt: input.now,
    version: a.version + 1,
  };
  if (!await store.compareAndSet(a.version, decided)) {
    throw new ApprovalError("NOT_PENDING", "approval revision changed during decision");
  }
  return decided;
}

/**
 * Consumes one dispatch against an APPROVED approval, atomically with the
 * attempt preparation. Re-validates params hash and cost ceiling at
 * dispatch time — an approval never widens after consumption.
 */
export async function consumeDispatch(
  store: ApprovalStore,
  input: {
    approvalId: string;
    userId: string;
    operationId: string;
    attemptNo: number;
    params: unknown;
    costMicrousd: number;
    now: number;
  },
): Promise<ApprovalDispatch> {
  const a = await store.get(input.approvalId);
  if (!a || a.userId !== input.userId) {
    throw new ApprovalError("NOT_FOUND", "approval not found");
  }
  if (!a.operationId || a.operationId !== input.operationId) {
    throw new ApprovalError("OPERATION_CHANGED", "dispatch operation differs from the approved operation");
  }
  if (!nonnegativeInteger(input.now) || !nonnegativeInteger(input.costMicrousd) ||
      !Number.isSafeInteger(input.attemptNo) || input.attemptNo < 1 ||
      !nonnegativeInteger(a.maxCostMicrousd) || !nonnegativeInteger(a.consumedCostMicrousd) ||
      !Number.isSafeInteger(a.maxDispatches) || a.maxDispatches < 1 || a.maxDispatches > 4 ||
      !nonnegativeInteger(a.consumedDispatches)) {
    throw new ApprovalError("INVALID_APPROVAL_LIMIT", "invalid dispatch limits or timestamp");
  }
  if (a.status !== "APPROVED") {
    throw new ApprovalError("NOT_APPROVED", `approval is ${a.status}`);
  }
  if (a.expiresAt <= input.now) {
    await store.compareAndSet(a.version, { ...a, status: "EXPIRED", version: a.version + 1 });
    throw new ApprovalError("EXPIRED", "approval expired before dispatch");
  }
  if (paramsHash(input.params) !== a.paramsHash) {
    throw new ApprovalError("PARAMS_CHANGED", "parameters differ from the approved hash");
  }
  const existing = await store.dispatches(a.id);
  if (existing.some((d) => d.operationId === input.operationId && d.attemptNo === input.attemptNo)) {
    throw new ApprovalError("DUPLICATE_DISPATCH", "this attempt was already authorized");
  }
  if (a.consumedDispatches >= a.maxDispatches) {
    throw new ApprovalError("DISPATCHES_EXHAUSTED", "no authorized dispatches remain");
  }
  if (input.costMicrousd > a.maxCostMicrousd - a.consumedCostMicrousd) {
    throw new ApprovalError("COST_EXCEEDS_CEILING", "dispatch cost exceeds the approved ceiling");
  }
  const dispatch: ApprovalDispatch = {
    approvalId: a.id,
    operationId: input.operationId,
    attemptNo: input.attemptNo,
    authorizedCostMicrousd: input.costMicrousd,
    createdAt: input.now,
  };
  const consumed = a.consumedDispatches + 1;
  if (!await store.compareAndSet(a.version, {
    ...a,
    consumedDispatches: consumed,
    consumedCostMicrousd: a.consumedCostMicrousd + input.costMicrousd,
    status: consumed >= a.maxDispatches ? "CONSUMED" : "APPROVED",
    version: a.version + 1,
  }, dispatch)) {
    throw new ApprovalError("APPROVAL_CONFLICT", "approval or dispatch changed during consumption");
  }
  return dispatch;
}
