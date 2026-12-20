import { describe, expect, it } from "vitest";
import { TransportRunner, composeCodeRunner, netlifyRunnerCapability, type RunnerTransport } from "../../src/server/coding/netlify-runner";
import { prepareCodeReview } from "../../src/server/coding/runner";
import type { Gate } from "../../src/server/artifacts/capabilities";
import type { Runtime } from "../../src/server/http/runtime";

const owner = "11111111-1111-4111-8111-111111111111";
const operation = "22222222-2222-4222-8222-222222222222";
const sha = "b".repeat(40);
const baseSha = "a".repeat(40);

const openGate: Gate = { authorizeOnce: async () => true, reconcile: async () => undefined };

const job = {
  kind: "runner" as const, owner, operation,
  objective: "corrigir o teste", repo: "dono/repo", baseSha, branch: "aion/corrige-teste",
  files: ["src/a.ts"], actions: ["edit", "check", "open-pr"] as const,
  deadline: Date.now() + 60_000, ceiling: 5000,
};

function fakeTransport(overrides: Partial<RunnerTransport> = {}) {
  const calls: string[] = [];
  const transport: RunnerTransport = {
    providerSpendCeilingEnforced:true,
    createRun: async input => { expect(input.ceilingMicrousd).toBe(job.ceiling); calls.push("create"); return { jobId: "netlify-job-7", pullRequest: 7 }; },
    cancelRun: async () => { calls.push("cancel"); },
    inspectPullRequest: async () => ({
      repo: "dono/repo", branch: "aion/corrige-teste", baseSha, merged: false,
      sha, files: ["src/a.ts"], diff: "diff --git a/src/a.ts", complete: true, checks: "PASSED",
    }),
    reviewCommit: async () => "APPROVED" as const,
    ...overrides,
  };
  return { transport, calls };
}

function adapter(transport: RunnerTransport) {
  return new TransportRunner(
    { repository: "dono/repo", allowedFiles: ["src/a.ts"], isolated: true, temporaryCredentials: true, restrictedNetwork: true },
    openGate, transport,
  );
}

describe("transport runner adapter (Fase 07)", () => {
  it("runs the full prepareCodeReview flow: create, inspect, review", async () => {
    const { transport, calls } = fakeTransport();
    const result = await prepareCodeReview(job, adapter(transport), new AbortController().signal);
    expect(result).toMatchObject({ jobId: "netlify-job-7", pr: 7, sha, checks: "PASSED", review: "APPROVED" });
    expect(calls).toEqual(["create"]);
  });

  it("rejects a pull request whose files escape the authorized scope", async () => {
    const { transport } = fakeTransport({
      inspectPullRequest: async () => ({
        repo: "dono/repo", branch: "aion/corrige-teste", baseSha, merged: false,
        sha, files: ["src/a.ts", "src/segredo.ts"], diff: "diff", complete: true, checks: "PASSED",
      }),
    });
    await expect(prepareCodeReview(job, adapter(transport), new AbortController().signal)).rejects.toThrow("RUNNER_SCOPE");
  });

  it("leaves the job pending without reconciling a verified receipt when create returns only jobId", async () => {
    const reconciles: Array<string | null> = [];
    const gate: Gate = {
      authorizeOnce: async () => true,
      reconcile: async (_op, receipt) => { reconciles.push(receipt); },
    };
    const { transport, calls } = fakeTransport({
      createRun: async () => { calls.push("create"); return { jobId: "netlify-job-pending-only" }; },
    });
    const pendingAdapter = new TransportRunner(
      { repository: "dono/repo", allowedFiles: ["src/a.ts"], isolated: true, temporaryCredentials: true, restrictedNetwork: true },
      gate, transport,
    );
    await expect(prepareCodeReview(job, pendingAdapter, new AbortController().signal))
      .rejects.toMatchObject({ message: "RUNNER_JOB_PENDING", jobId: "netlify-job-pending-only" });
    expect(calls).toEqual(["create"]);
    // runBound finally reconciles null → pending, never a verified receipt hash
    expect(reconciles).toEqual([null]);
  });

  it("rejects jobs for another repository or outside the allowed files before any transport call", async () => {
    const { transport, calls } = fakeTransport();
    await expect(prepareCodeReview({ ...job, repo: "dono/outro" }, adapter(transport), new AbortController().signal))
      .rejects.toThrow("RUNNER_DISABLED");
    await expect(prepareCodeReview({ ...job, files: ["src/b.ts"] }, adapter(transport), new AbortController().signal))
      .rejects.toThrow("RUNNER_DISABLED");
    expect(calls).toEqual([]);
  });

  it("stays uncomposed without homologation, a bound transport or the authorized scope", () => {
    const rt = { authPool: {}, config: {} } as unknown as Runtime;
    const { transport } = fakeTransport();
    const full: Record<string, string> = {
      AION_RUNNER_HOMOLOGATED: "1", AION_RUNNER_REPOSITORY: "dono/repo",
      AION_RUNNER_ALLOWED_FILES: JSON.stringify(["src/a.ts"]), AION_RUNNER_ISOLATED: "1",
      AION_RUNNER_TEMPORARY_CREDENTIALS: "1", AION_RUNNER_RESTRICTED_NETWORK: "1",
    };
    expect(composeCodeRunner(rt, { ...full, AION_RUNNER_HOMOLOGATED: "0" }, transport)).toBeNull();
    expect(composeCodeRunner(rt, {})).toBeNull();
    expect(composeCodeRunner(rt, full)).toBeNull();
    expect(composeCodeRunner(rt, { ...full, AION_RUNNER_REPOSITORY: "not-a-repo" }, transport)).toBeNull();
    expect(composeCodeRunner(rt, { ...full, AION_RUNNER_ALLOWED_FILES: "[]" }, transport)).toBeNull();
    expect(composeCodeRunner(rt, { ...full, AION_RUNNER_ALLOWED_FILES: "not-json" }, transport)).toBeNull();
    expect(composeCodeRunner(rt, { ...full, AION_RUNNER_ALLOWED_FILES: JSON.stringify(["../escape.ts"]) }, transport)).toBeNull();
    expect(composeCodeRunner(rt, { ...full, AION_RUNNER_ISOLATED: "0" }, transport)).toBeNull();
    expect(composeCodeRunner(rt, { ...full, AION_RUNNER_TEMPORARY_CREDENTIALS: "0" }, transport)).toBeNull();
    expect(composeCodeRunner(rt, { ...full, AION_RUNNER_RESTRICTED_NETWORK: "0" }, transport)).toBeNull();
    expect(composeCodeRunner({ config: {} } as unknown as Runtime, full, transport)).toBeNull();
    expect(netlifyRunnerCapability.state).toBe("BLOCKED");
    expect(netlifyRunnerCapability.reason).toBe("RUNTIME_CONTRACT_NOT_VERIFIED");
  });

  it("composed runner completes the gated cycle once; the gate refuses a replay", async () => {
    const gate = gatePool();
    const rt = { authPool: gate.pool, config: {} } as unknown as Runtime;
    const { transport, calls } = fakeTransport();
    const composed = composeCodeRunner(rt, {
      AION_RUNNER_HOMOLOGATED: "1", AION_RUNNER_REPOSITORY: "dono/repo",
      AION_RUNNER_ALLOWED_FILES: JSON.stringify(["src/a.ts"]), AION_RUNNER_ISOLATED: "1",
      AION_RUNNER_TEMPORARY_CREDENTIALS: "1", AION_RUNNER_RESTRICTED_NETWORK: "1",
    }, transport);
    if (!(composed instanceof TransportRunner)) throw Error("expected a composed TransportRunner");
    expect(composed.repository).toBe("dono/repo");
    expect(composed.productionSecrets).toBe(false);
    const result = await prepareCodeReview(job, composed, new AbortController().signal);
    expect(result).toMatchObject({ jobId: "netlify-job-7", pr: 7, sha, checks: "PASSED", review: "APPROVED" });
    expect(calls).toEqual(["create"]);
    expect(gate.authorized.size).toBe(1);
    expect(gate.appended.map((event) => event.eventType)).toEqual(["CAPABILITY_RECONCILED"]);
    await expect(prepareCodeReview(job, composed, new AbortController().signal)).rejects.toThrow("CAPABILITY_DENIED");
    expect(calls).toEqual(["create"]);
  });
});

function gatePool() {
  const authorized = new Map<string, { userId: string; metadata: Record<string, unknown> }>();
  const appended: Array<{ userId: string; eventType: string; resourceId: string; metadata: Record<string, unknown> }> = [];
  let serial = 0;
  const pool = {
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
      if (sql.includes("INSERT INTO audit_events") && sql.includes("ON CONFLICT")) {
        const [id, userId, , metadata] = params as [string, string, string, Record<string, unknown>];
        if (authorized.has(id)) return { rows: [] };
        authorized.set(id, { userId, metadata });
        return { rows: [{ id }] };
      }
      if (sql.includes("SELECT user_id FROM audit_events")) {
        const [id] = params as [string];
        const found = authorized.get(id);
        return { rows: found ? [{ user_id: found.userId }] : [] };
      }
      if (sql.includes("INSERT INTO audit_events")) {
        const [userId, eventType, resourceId, metadata] = params as [string, string, string, Record<string, unknown>];
        appended.push({ userId, eventType, resourceId, metadata });
        serial++;
        return { rows: [{ id: "event-" + serial }] };
      }
      throw Error("unexpected gate query");
    },
  } as unknown as Runtime["authPool"];
  return { pool, authorized, appended };
}
