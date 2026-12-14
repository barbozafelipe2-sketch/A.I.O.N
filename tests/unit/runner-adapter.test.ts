import { describe, expect, it } from "vitest";
import { TransportRunner, composeCodeRunner, type RunnerTransport } from "../../src/server/coding/netlify-runner";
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
    createRun: async () => { calls.push("create"); return { pullRequest: 7 }; },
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
    expect(result).toMatchObject({ pr: 7, sha, checks: "PASSED", review: "APPROVED" });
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

  it("rejects jobs for another repository or outside the allowed files before any transport call", async () => {
    const { transport, calls } = fakeTransport();
    await expect(prepareCodeReview({ ...job, repo: "dono/outro" }, adapter(transport), new AbortController().signal))
      .rejects.toThrow("RUNNER_DISABLED");
    await expect(prepareCodeReview({ ...job, files: ["src/b.ts"] }, adapter(transport), new AbortController().signal))
      .rejects.toThrow("RUNNER_DISABLED");
    expect(calls).toEqual([]);
  });

  it("stays uncomposed without homologation or a homologated URL binding", () => {
    const rt = { authPool: {}, config: {} } as unknown as Runtime;
    expect(composeCodeRunner(rt, {})).toBeNull();
    const env = {
      AION_RUNNER_HOMOLOGATED: "1", AION_RUNNER_API_URL: "https://other.example",
      AION_HOMOLOGATED_RUNNER_URL: "https://runner.example", AION_RUNNER_API_TOKEN: "t",
      AION_RUNNER_SITE_ID: "site", AION_RUNNER_REPOSITORY: "dono/repo",
      AION_RUNNER_ALLOWED_FILES: JSON.stringify(["src/a.ts"]),
    };
    expect(composeCodeRunner(rt, env)).toBeNull();
    const runner = composeCodeRunner(rt, { ...env, AION_RUNNER_API_URL: "https://runner.example" });
    expect(runner?.repository).toBe("dono/repo");
    expect(runner?.productionSecrets).toBe(false);
  });
});
