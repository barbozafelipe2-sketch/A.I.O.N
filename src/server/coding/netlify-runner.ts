import { z } from "zod";
import type { Gate, Job } from "../artifacts/capabilities.js";
import type { Runtime } from "../http/runtime.js";
import type { Runner } from "./runner.js";

/** Internal fixture transport. The application never composes this adapter. */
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


export const netlifyRunnerUnavailable="NETLIFY_AGENT_RUNNER_UNAVAILABLE";

/** Availability is a server contract, never inferred from a URL, credential,
 * status message or configured toggle. This status is safe to expose to owner UI. */
export const netlifyRunnerCapability=Object.freeze({
  provider:"NETLIFY_AGENT_RUNNER" as const,agent:"CLAUDE_CODE" as const,
  state:"BLOCKED" as const,reason:"AUTONOMOUS_DISPATCH_PROHIBITED" as const,
  operatorLaunch:"EXPLICIT_PER_TASK" as const,automatedObservation:"READ_ONLY_KNOWN_AUTHORIZED_RUN" as const,
  supportedOperatorSurfaces:["NETLIFY_DASHBOARD","NETLIFY_CLI"] as const,
});

/** Product policy prohibits in-app Runner startup, even if a provider API
 * becomes available. Only a separately authorized operator may launch a run. */
export function composeCodeRunner(_rt: Runtime, _env: Record<string,string|undefined> = process.env): Runner|null {
  return null;
}
