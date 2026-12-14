import { z } from "zod";
import type { Gate, Job } from "../artifacts/capabilities.js";
import { createPostgresCapabilityGate } from "../artifacts/capability-gate.js";
import type { Runtime } from "../http/runtime.js";
import type { Runner } from "./runner.js";

/**
 * Agent Runner provider for the F07 runner boundary: an adapter over an
 * injected HTTP transport, behind the durable capability Gate.
 * prepareCodeReview already enforces the whole discipline — isolated
 * environment, temporary credentials, restricted network, no production
 * secrets, file scope, an opened PR and an independent review, never a
 * merge — but it had no adapter to run against. This is that adapter.
 *
 * The transport is the homologation surface: the concrete endpoint
 * contract of the approved runner service (Netlify Agent Runner,
 * docs/homologation.md — execution BLOCKED there until homologated,
 * and it consumes plan credits) is bound only by the composition
 * below, which refuses any base URL that is not the homologated one.
 * Until then composeCodeRunner returns null and prepareCodeReview
 * keeps answering RUNNER_DISABLED.
 */
export interface RunnerTransport {
  createRun(input: {
    repo: string; branch: string; baseSha: string; objective: string;
    files: readonly string[]; operation: string; signal: AbortSignal;
  }): Promise<{ pullRequest: number }>;
  cancelRun(operation: string, signal: AbortSignal): Promise<void>;
  inspectPullRequest(repo: string, pr: number, signal: AbortSignal): Promise<unknown>;
  reviewCommit(input: { diff: string; sha: string; signal: AbortSignal }): Promise<"APPROVED" | "CHANGES_REQUESTED">;
}

type RunnerJob = Extract<Job, { kind: "runner" }>;

export class TransportRunner implements Runner {
  readonly repository: string;
  readonly allowedFiles: ReadonlySet<string>;
  readonly isolated: boolean;
  readonly temporaryCredentials: boolean;
  readonly restrictedNetwork: boolean;
  readonly productionSecrets = false as const;
  private readonly gate: Gate;
  private readonly transport: RunnerTransport;

  constructor(
    config: {
      repository: string; allowedFiles: readonly string[];
      isolated: boolean; temporaryCredentials: boolean; restrictedNetwork: boolean;
    },
    gate: Gate,
    transport: RunnerTransport,
  ) {
    this.repository = config.repository;
    this.allowedFiles = new Set(config.allowedFiles);
    this.isolated = config.isolated;
    this.temporaryCredentials = config.temporaryCredentials;
    this.restrictedNetwork = config.restrictedNetwork;
    this.gate = gate;
    this.transport = transport;
  }

  authorizeOnce(binding: Parameters<Gate["authorizeOnce"]>[0]) { return this.gate.authorizeOnce(binding); }
  reconcile(operation: string, receiptHash: string | null) { return this.gate.reconcile(operation, receiptHash); }

  async start(request: RunnerJob, signal: AbortSignal) {
    const created = await this.transport.createRun({
      repo: request.repo, branch: request.branch, baseSha: request.baseSha,
      objective: request.objective, files: request.files, operation: request.operation, signal,
    });
    return z.number().int().positive().safe().parse(created.pullRequest);
  }
  async cancel(operation: string) { await this.transport.cancelRun(operation, new AbortController().signal); }
  async inspectPullRequest(repo: string, pr: number, signal: AbortSignal) {
    return this.transport.inspectPullRequest(repo, pr, signal);
  }
  async review(diff: string, sha: string, signal: AbortSignal) {
    return this.transport.reviewCommit({ diff, sha, signal });
  }
}

const runCreated = z.object({ pull_request: z.number().int().positive() }).passthrough();
const reviewVerdict = z.object({ verdict: z.enum(["APPROVED", "CHANGES_REQUESTED"]) }).passthrough();

/** HTTP binding for the runner transport. Endpoint shapes are the
 * homologated service contract supplied by composition — this class
 * only guarantees authenticated, validated, abort-aware calls. */
export function createHttpRunnerTransport(config: { baseUrl: string; token: string; siteId: string }): RunnerTransport {
  const url = new URL(config.baseUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw Error("RUNNER_URL_INVALID");
  if (!config.token || !config.siteId) throw Error("RUNNER_CONFIG_REQUIRED");
  const root = url.origin + url.pathname.replace(/\/$/, "");
  const call = async (path: string, init: { method: string; body?: unknown; signal: AbortSignal }) => {
    let response: Response;
    try {
      response = await fetch(root + path, {
        method: init.method, redirect: "error", signal: init.signal,
        headers: { authorization: "Bearer " + config.token, ...(init.body ? { "content-type": "application/json" } : {}) },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch { throw Error("RUNNER_TRANSPORT_UNCERTAIN"); }
    if (!response.ok) throw Error("RUNNER_TRANSPORT_REJECTED");
    return response;
  };
  return {
    async createRun(input) {
      const response = await call(`/sites/${config.siteId}/agent-runs`, {
        method: "POST", signal: input.signal,
        body: { repo: input.repo, branch: input.branch, base_sha: input.baseSha, objective: input.objective, files: [...input.files], operation: input.operation },
      });
      const parsed = runCreated.safeParse(await response.json().catch(() => null));
      if (!parsed.success) throw Error("RUNNER_TRANSPORT_INVALID");
      return { pullRequest: parsed.data.pull_request };
    },
    async cancelRun(operation, signal) {
      await call(`/sites/${config.siteId}/agent-runs/${encodeURIComponent(operation)}`, { method: "DELETE", signal });
    },
    async inspectPullRequest(repo, pr, signal) {
      const response = await call(`/repos/${repo}/pull-requests/${pr}`, { method: "GET", signal });
      return response.json().catch(() => null);
    },
    async reviewCommit(input) {
      const response = await call(`/reviews`, { method: "POST", signal: input.signal, body: { diff: input.diff, sha: input.sha } });
      const parsed = reviewVerdict.safeParse(await response.json().catch(() => null));
      if (!parsed.success) throw Error("RUNNER_TRANSPORT_INVALID");
      return parsed.data.verdict;
    },
  };
}

/** Trusted server-side composition; null until the runner is homologated
 * with an explicit binding (repository, file scope, isolation claims). */
export function composeCodeRunner(rt: Runtime, env: Record<string, string | undefined> = process.env): Runner | null {
  if (env.AION_RUNNER_HOMOLOGATED !== "1" || !rt.authPool) return null;
  const baseUrl = env.AION_RUNNER_API_URL, token = env.AION_RUNNER_API_TOKEN, siteId = env.AION_RUNNER_SITE_ID;
  const repository = env.AION_RUNNER_REPOSITORY;
  if (!baseUrl || baseUrl !== env.AION_HOMOLOGATED_RUNNER_URL || !token || !siteId) return null;
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) return null;
  let allowedFiles: unknown;
  try { allowedFiles = JSON.parse(env.AION_RUNNER_ALLOWED_FILES ?? ""); } catch { return null; }
  const files = z.array(z.string().min(1).max(240)).min(1).max(48).safeParse(allowedFiles);
  if (!files.success) return null;
  return new TransportRunner(
    { repository, allowedFiles: files.data, isolated: true, temporaryCredentials: true, restrictedNetwork: true },
    createPostgresCapabilityGate(rt.authPool),
    createHttpRunnerTransport({ baseUrl, token, siteId }),
  );
}
