import { describe, expect, it, vi } from "vitest";
import { executeMissionTool, missionApprovalHash } from "../../src/server/missions/mission-tool-runtime";
import { InMemoryJournal } from "../../src/server/journal/journal";
import type { PreparedTool } from "../../src/server/missions/mission-tool-contract";
import type { RunnerTransport } from "../../src/server/coding/netlify-runner";

/** InMemoryJournal plus the receipt lookup the durable dispatch performs. */
class TestJournal extends InMemoryJournal {
  async getReceipt(operationId: string, attemptNo: number) {
    const entries = await this.listSince(0);
    return entries.find((e) => e.kind === "RECEIPT" && e.operationId === operationId && e.attemptNo === attemptNo) ?? null;
  }
}

const effects = vi.hoisted(() => ({
  reserve: vi.fn(),
  release: vi.fn(async () => undefined),
  journal: undefined as unknown as TestJournal,
}));
vi.mock("../../src/server/budget/postgres-controls.js", async (original) => ({
  ...await original<Record<string, unknown>>(),
  PostgresControls: class { reserve = effects.reserve; releaseBeforeDispatch = effects.release; },
}));
vi.mock("../../src/server/journal/blob-journal.js", () => ({
  netlifyIndependentJournal: () => effects.journal,
}));
vi.mock("../../src/server/integrations/workspace/hosted-write.js", async (original) => ({
  ...await original<Record<string, unknown>>(),
  executeWorkspaceWrite: vi.fn(async () => { throw Error("MUST_NOT_RUN"); }),
}));
vi.mock("../../src/server/artifacts/delivery.js", async (original) => ({
  ...await original<Record<string, unknown>>(),
  produce: vi.fn(async () => { throw Error("MUST_NOT_RUN"); }),
}));

const user = "00000000-0000-4000-8000-000000000001";
const taskId = "00000000-0000-4000-8000-000000000002";
const stepId = "00000000-0000-4000-8000-000000000003";
const operationId = "00000000-0000-4000-8000-000000000004";
const approvalId = "00000000-0000-4000-8000-000000000005";
const sessionId = "00000000-0000-4000-8000-000000000006";
const planId = "00000000-0000-4000-8000-000000000007";
const reservationId = "00000000-0000-4000-8000-000000000008";
const attemptId = "00000000-0000-4000-8000-000000000009";
const sha = "c".repeat(40);
const baseSha = "a".repeat(40);
const ceiling = 5000;

const spec = {
  kind: "runner" as const,
  request: {
    objective: "corrigir o teste", repo: "dono/repo", baseSha, branch: "aion/corrige-teste",
    files: ["src/a.ts"], actions: ["edit", "check", "open-pr"] as ("edit" | "check" | "open-pr")[], ceiling,
  },
};
const prepared: PreparedTool = { spec, operationId };
const approval = {
  approvalId, sessionId, expiresAt: Date.now() + 600_000,
  paramsHash: missionApprovalHash(prepared),
};
const inputRef = JSON.stringify({ instruction: "Corrigir o teste", tool: spec, prepared: { ...prepared, approval } });
const wake = { schemaVersion: 1 as const, taskId, stepId, operationId };

const homologatedEnv: Record<string, string> = {
  AION_MISSION_TOOLS_ENABLED: "1",
  AION_RUNNER_HOMOLOGATED: "1",
  AION_RUNNER_REPOSITORY: "dono/repo",
  AION_RUNNER_ALLOWED_FILES: JSON.stringify(["src/a.ts"]),
  AION_RUNNER_ISOLATED: "1",
  AION_RUNNER_TEMPORARY_CREDENTIALS: "1",
  AION_RUNNER_RESTRICTED_NETWORK: "1",
};

const reportedCost=1200;
function fakeTransport(cost:unknown={operation:operationId,pullRequest:7,actualMicrousd:reportedCost}) {
  const calls: string[] = [];
  const transport: RunnerTransport = {
    providerSpendCeilingEnforced:true,
    readRunResult:async()=>null,
    createRun: async () => { calls.push("create"); return { jobId: "netlify-job-7", pullRequest: 7 }; },
    cancelRun: async () => { calls.push("cancel"); },
    inspectPullRequest: async () => ({
      repo: "dono/repo", branch: "aion/corrige-teste", baseSha, merged: false,
      sha, files: ["src/a.ts"], diff: "diff --git a/src/a.ts", complete: true, checks: "PASSED", checkEvidence: {workflowId: 1, runId: 2, attempt: 1, headSha: sha},
    }),
    reviewCommit: async () => "APPROVED" as const,
    readRunCost: async () => cost,
  };
  return { transport, calls };
}

/** Stateful in-memory stand-in for every SQL surface the mission runner path touches. */
function fakeDb(runnerEnabled=true) {
  const state = {
    worker: "",
    providerRef: null as string | null,
    op: null as null | { id: string; task_id: string; step_id: string; tool_id: string; params_hash: string; risk: string; status: string; approval_id: string | null },
    reservation: { id: reservationId, amount_microusd: String(ceiling), pricing_version: "mission-tool-v1", status: "HELD", attempt_no: 1 },
    attempt: { id: attemptId, status: "RESERVED", dispatch_authorized_epoch: 1, dispatch_started_at: null as Date | null },
    brain: { owner: null as string | null, fence: 1 },
    capability: new Map<string, { userId: string; metadata: Record<string, unknown> }>(),
    capabilityAppended: [] as Array<{ eventType: string; metadata: Record<string, unknown> }>,
    costLedger: [] as unknown[][],
    blockReason: null as string | null,
    stepDone: false,
    taskConfirmed: false,
  };
  const query = async (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
    if (sql.includes("SELECT conversation_id FROM tasks") && sql.includes("acceptance ? 'chatOrigin'")) {
      expect(params.slice(0, 2)).toEqual([user, taskId]);
      return { rows: [] }; // This fixture runs a manually created mission.
    }
    if(sql==="SELECT runner_enabled FROM user_settings WHERE user_id=$1"){
      expect(params).toEqual([user]);
      return {rows:[{runner_enabled:runnerEnabled}]};
    }
    // capability gate (durable, audit_events)
    if (sql.includes("INSERT INTO audit_events") && sql.includes("ON CONFLICT")) {
      const [id, userId, , metadata] = params as [string, string, string, Record<string, unknown>];
      if (state.capability.has(id)) return { rows: [] };
      state.capability.set(id, { userId, metadata });
      return { rows: [{ id }] };
    }
    if (sql.includes("SELECT user_id FROM audit_events")) {
      const found = state.capability.get(params[0] as string);
      return { rows: found ? [{ user_id: found.userId }] : [] };
    }
    if (sql.includes("INSERT INTO audit_events") && sql.includes("actor_id")) {
      state.capabilityAppended.push({ eventType: params[1] as string, metadata: params[3] as Record<string, unknown> });
      return { rows: [{ id: "capability-event" }] };
    }
    if (sql.includes("INSERT INTO audit_events")) return { rows: [] }; // durable-dispatch audit
    if (sql.includes("SELECT safe_metadata FROM audit_events")) {
      return { rows: [{ safe_metadata: { bucketIds: ["bucket-1", "bucket-2", "bucket-3"], amount: ceiling,
        missionPolicy: {id: "policy-1", version: 1, policyLimit: ceiling, limit: ceiling} } }] };
    }
    if (sql.includes("SELECT t.id,t.kind,t.root_task_id FROM operations")) return {rows:[{id:taskId,kind:"MISSION",root_task_id:null}]};
    if (sql.includes("SELECT id,scope,bucket_key,reserved_microusd")) return {rows:[
      {id:"bucket-1", scope:"DAILY", bucket_key:"2026-12-16", reserved_microusd:String(ceiling)},
      {id:"bucket-2", scope:"MONTHLY", bucket_key:"2026-12", reserved_microusd:String(ceiling)},
      {id:"bucket-3", scope:"MISSION", bucket_key:taskId, reserved_microusd:String(ceiling)},
    ]};
    if (sql.includes("SELECT bucket_id,amount_microusd::text FROM reservation_buckets"))
      return {rows:["bucket-1","bucket-2","bucket-3"].map(bucket_id=>({bucket_id,amount_microusd:String(ceiling)}))};
    if (sql.includes("SELECT clock_timestamp() AS now")) return {rows:[{now:new Date("2026-12-16T00:00:00.000Z")}]};
    if (sql.includes("SELECT id,version,limit_microusd::text FROM budget_limits"))
      return {rows:[{id:"policy-1",version:1,limit_microusd:String(ceiling)}]};
    // claim
    if (sql.includes("SELECT c.control_epoch")) return { rows: [{ control_epoch: 1 }] };
    if (sql.includes("SELECT t.id,t.project_id,t.deadline_at,s.id AS step_id")) {
      return { rows: [{ id: taskId, project_id: null, step_id: stepId, plan_id: planId, input_ref: inputRef }] };
    }
    if (sql.includes("SELECT a.id FROM approvals")) return { rows: [{ id: approvalId }] };
    if (sql.includes("INSERT INTO operations(id,user_id,task_id,step_id,tool_id")) {
      state.op = {
        id: params[0] as string, task_id: params[2] as string, step_id: params[3] as string,
        tool_id: params[4] as string, params_hash: params[5] as string, risk: params[6] as string,
        status: "PREPARED", approval_id: params[8] as string | null,
      };
      return { rows: [{ id: operationId }] };
    }
    if (sql.includes("UPDATE tasks SET status='RUNNING',lease_owner")) {
      state.worker = params[2] as string;
      return { rows: [{ fence: 1 }] };
    }
    if (sql.includes("UPDATE steps SET status='RUNNING',lease_owner")) return { rows: [{ fence: 1 }] };
    // durable dispatch lock / authorize
    if (sql.includes("SELECT dispatch_enabled,control_epoch")) return { rows: [{ dispatch_enabled: true, control_epoch: 1 }] };
    if (sql.includes("INSERT INTO execution_locks")) return { rows: [] };
    if (sql.includes("SELECT owner,fence FROM execution_locks") && sql.includes("AND owner=$1")) {
      return { rows: state.brain.owner === params[0] ? [{ owner: state.brain.owner, fence: state.brain.fence }] : [] };
    }
    if (sql.includes("SELECT owner,fence FROM execution_locks")) return { rows: [{ owner: state.brain.owner, fence: state.brain.fence }] };
    if (sql.includes("UPDATE execution_locks SET owner=$1")) { state.brain.owner = params[0] as string; return { rows: [] }; }
    if (sql.includes("UPDATE execution_locks SET owner=NULL")) { state.brain.owner = null; return { rows: [] }; }
    if (sql.includes("SELECT id,task_id,step_id,params_hash,tool_id,risk,status,approval_id FROM operations")) {
      return { rows: state.op ? [{ ...state.op }] : [] };
    }
    if (sql.includes("FROM tasks WHERE user_id=$1 AND id=$2 FOR UPDATE")) {
      return { rows: [{ status: "RUNNING", lease_owner: state.worker, fence: 1, valid: true, allowed: true }] };
    }
    if (sql.includes("FROM steps WHERE user_id=$1 AND id=$2")) {
      return { rows: [{ status: "RUNNING", kind: "TOOL", lease_owner: state.worker, fence: 1, valid: true }] };
    }
    if (sql.includes("SELECT project_id,kind FROM tasks")) return { rows: [{ project_id: null, kind: "MISSION" }] };
    if (sql.includes("root_task_id")) return { rows: [{ id: taskId }] };
    if (sql.includes("SELECT s.input_ref FROM tasks t")) return { rows: [{ input_ref: inputRef }] };
    if (sql.includes("UPDATE approvals SET status='CONSUMED'")) return { rows: [{ id: approvalId }] };
    if (sql.includes("INSERT INTO approval_dispatches")) return { rows: [] };
    if (sql.includes("UPDATE operation_attempts SET status='DISPATCHING'")) {
      state.attempt.status = "DISPATCHING"; state.attempt.dispatch_started_at = new Date();
      return { rows: [] };
    }
    if (sql.includes("UPDATE operations SET status='DISPATCHING'")) { if (state.op) state.op.status = "DISPATCHING"; return { rows: [] }; }
    if (sql.includes("SELECT id,amount_microusd,pricing_version,status,attempt_no FROM budget_reservations")) {
      return { rows: [{ ...state.reservation }] };
    }
    if (sql.includes("SELECT id,status,dispatch_authorized_epoch,dispatch_started_at FROM operation_attempts")) {
      return { rows: [{ ...state.attempt }] };
    }
    if (sql.includes("SET provider_ref=$6")){
      expect(sql).toContain("us.runner_enabled IS TRUE");
      if(!runnerEnabled||state.providerRef!==null)return {rows:[]};
      state.providerRef=params[5] as string;
      return {rows:[{id:operationId}]};
    }
    if (sql.includes("SET provider_ref=$7")){
      if(state.providerRef!==params[5])return {rows:[]};
      state.providerRef=params[6] as string;
      return {rows:[{id:operationId}]};
    }
    // stage receipt
    if (sql.includes("SELECT o.id FROM tasks t")) return { rows: [{ id: operationId }] };
    if (sql.includes("INSERT INTO checkpoints")) return { rows: [] };
    // settle
    if (sql.includes("SELECT reservation_id,amount_microusd,accuracy FROM cost_ledger")) return { rows: [] };
    if (sql.includes("SELECT id FROM budget_buckets")) return { rows: [{ id: params[1] }] };
    if (sql.includes("UPDATE budget_buckets")) return { rows: [{ id: params[1] }] };
    if (sql.includes("INSERT INTO cost_ledger")) { state.costLedger.push(params); return { rows: [] }; }
    if (sql.includes("UPDATE budget_reservations SET status='SETTLED'")) { state.reservation.status = "SETTLED"; return { rows: [] }; }
    if (sql.includes("UPDATE operation_attempts SET status='CONFIRMED'")) { state.attempt.status = "CONFIRMED"; return { rows: [] }; }
    if (sql.includes("UPDATE operations SET status='CONFIRMED'")) { if (state.op) state.op.status = "CONFIRMED"; return { rows: [] }; }
    // project
    if (sql.includes("SELECT status,cancel_requested_at,pause_requested_at,COALESCE(deadline_at<=clock_timestamp(),false) AS deadline_passed FROM tasks")) {
      return { rows: [{ status: "RUNNING", cancel_requested_at: null, pause_requested_at: null }] };
    }
    if (sql.includes("SELECT s.status,s.output_ref FROM steps")) return { rows: [{ status: "RUNNING", output_ref: null }] };
    if (sql.includes("SELECT o.id,r.amount_microusd FROM operations o JOIN budget_reservations")) {
      return { rows: state.op?.status === "CONFIRMED" && state.reservation.status === "SETTLED" ? [{ id: operationId, amount_microusd: String(ceiling) }] : [] };
    }
    if (sql.includes("UPDATE steps SET status=$4,output_ref=$3")) { state.stepDone = params[3] === "DONE"; return { rows: [] }; }
    if (sql.includes("UPDATE tasks SET status=$3,reason_code=$4,lease_owner=NULL")) { state.taskConfirmed = params[3] === "MISSION_TOOL_CONFIRMED"; return { rows: [] }; }
    if (sql.includes("INSERT INTO task_events")) return { rows: [] };
    // block path
    if (sql.includes("SELECT id FROM budget_reservations")) return { rows: [] };
    if (sql.includes("UPDATE tasks SET status=CASE WHEN")) { state.blockReason = params[4] as string; return { rows: [{ id: taskId }] }; }
    if (sql.includes("UPDATE steps SET status='FAILED'")) return { rows: [] };
    if (sql.includes("SELECT status FROM tasks")) return { rows: [{ status: "BLOCKED" }] };
    if (sql.includes("SELECT user_id FROM system_controls")) return { rows: [] };
    throw new Error("Unexpected SQL: " + sql.slice(0, 120));
  };
  const pool = {
    query,
    connect: async () => ({ query, release: () => undefined }),
  };
  return { pool, state };
}

describe("mission runner dispatch (audit bloco 3/5)", () => {
  it("flag on + approval + gate: dispatches the fake runner, verifies and settles end to end", async () => {
    effects.journal = new TestJournal();
    effects.reserve.mockResolvedValue({ id: reservationId });
    const { pool, state } = fakeDb();
    const { transport, calls } = fakeTransport();
    const rt = { authPool: pool, config: {} } as unknown as Parameters<typeof executeMissionTool>[0];
    const done = await executeMissionTool(rt, user, wake, homologatedEnv, { runnerTransport: transport });
    expect(done).toBe(true);
    expect(calls).toEqual(["create"]);
    // durable capability gate authorized once and reconciled the receipt
    expect(state.capability.size).toBe(1);
    const [authorization] = [...state.capability.values()];
    expect(JSON.parse(authorization?.metadata as unknown as string)).toMatchObject({ kind: "runner", ceiling });
    expect(state.capabilityAppended.map((event) => event.eventType)).toEqual(["CAPABILITY_RECONCILED"]);
    expect(JSON.parse(state.capabilityAppended[0]?.metadata as unknown as string)).toMatchObject({ receiptHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // budget settled with the runner category and reported accuracy
    expect(state.costLedger).toHaveLength(1);
    expect(state.costLedger[0]?.[8]).toBe("RUNNER");
    expect(state.costLedger[0]?.[5]).toBe("REPORTED");
    const receipt = await effects.journal.getReceipt(operationId, 1);
    expect(receipt?.state).toBe("CONFIRMED");
    expect(receipt?.metadata).toMatchObject({ accuracy: "REPORTED", actualMicrousd: reportedCost });
    expect(state.stepDone).toBe(true);
    expect(state.taskConfirmed).toBe(true);
  });

  it.each([null, {operation:taskId,pullRequest:7,actualMicrousd:1200}, {operation:operationId,pullRequest:7,actualMicrousd:ceiling+1}])("leaves cost unsettled when the charge is unconfirmed (%j)", async (report) => {
    effects.journal = new TestJournal();
    effects.reserve.mockResolvedValue({ id: reservationId });
    const { pool, state } = fakeDb();
    const { transport, calls } = fakeTransport(report);
    const rt = { authPool: pool, config: {} } as unknown as Parameters<typeof executeMissionTool>[0];
    expect(await executeMissionTool(rt,user,wake,homologatedEnv,{runnerTransport:transport})).toBe(false);
    expect(calls).toEqual(["create"]);
    expect(state.costLedger).toEqual([]);
    expect(state.stepDone).toBe(false);
  });

  it("owner preference off blocks dispatch before reserving any credit", async () => {
    effects.journal = new TestJournal();
    effects.reserve.mockClear();
    const {pool,state}=fakeDb(false);
    const {transport,calls}=fakeTransport();
    const rt={authPool:pool,config:{}} as unknown as Parameters<typeof executeMissionTool>[0];
    expect(await executeMissionTool(rt,user,wake,homologatedEnv,{runnerTransport:transport})).toBe(false);
    expect(state.blockReason).toBe("RUNNER_OFF");
    expect(effects.reserve).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("refuses paid dispatch before reserve when the provider cap is unproven", async () => {
    effects.journal = new TestJournal();
    effects.reserve.mockClear();
    const {pool,state}=fakeDb(),{transport,calls}=fakeTransport();
    const rt={authPool:pool,config:{}} as unknown as Parameters<typeof executeMissionTool>[0];
    const done=await executeMissionTool(rt,user,wake,homologatedEnv,{runnerTransport:{...transport,providerSpendCeilingEnforced:false}});
    expect(done).toBe(false);
    expect(state.blockReason).toBe("RUNNER_PROVIDER_CAP_UNAVAILABLE");
    expect(effects.reserve).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
  it("flag off: keeps the historical fail-closed block and never touches the transport", async () => {
    effects.journal = new TestJournal();
    effects.reserve.mockClear();
    const { pool, state } = fakeDb();
    const { transport, calls } = fakeTransport();
    const rt = { authPool: pool, config: {} } as unknown as Parameters<typeof executeMissionTool>[0];
    const env = { ...homologatedEnv };
    delete env.AION_RUNNER_HOMOLOGATED;
    const done = await executeMissionTool(rt, user, wake, env, { runnerTransport: transport });
    expect(done).toBe(false);
    expect(state.blockReason).toBe("NETLIFY_AGENT_RUNNER_UNAVAILABLE");
    expect(calls).toEqual([]);
    expect(effects.reserve).not.toHaveBeenCalled();
    expect(await effects.journal.getIntent(operationId, 1)).toBeNull();
    expect(state.capability.size).toBe(0);
  });
});
