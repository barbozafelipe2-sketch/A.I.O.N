import { z } from "zod";
import type { AuthSql } from "../auth/postgres.js";
import type { Gate, Job } from "../artifacts/capabilities.js";
import { createPostgresCapabilityGate } from "../artifacts/capability-gate.js";
import type { Runtime } from "../http/runtime.js";
import type { Runner } from "./runner.js";

/** Transport seam for the Agent Runner. No production transport is bound:
 * the alternative HTTP transport was removed (e254d867) because Netlify's
 * documented surfaces (dashboard/CLI) expose no verifiable in-app execution
 * contract. A transport may only be supplied by a trusted hosted layer that
 * homologated one; tests inject a fake through the same seam. */
export type RunnerDispatchRequest = {
  repo: string; branch: string; baseSha: string; objective: string;
  files: readonly string[]; operation: string; ceilingMicrousd?:number; signal: AbortSignal;
};
export const terminalRunnerCostSchema=z.object({
  operation:z.string().uuid(),jobId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/),
  repo:z.string(),branch:z.string(),baseSha:z.string().regex(/^[a-f0-9]{40}$/),
  providerState:z.enum(["done","error","cancelled","archived"]),actualMicrousd:z.number().int().nonnegative().safe(),
  billingReferenceHash:z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type TerminalRunnerCost=z.infer<typeof terminalRunnerCostSchema>;
export interface RunnerTransport {
  /** True only for an adapter that makes the maximum enforceable by the provider.
   * A local timeout/reservation or an environment flag cannot attest to this. */
  readonly providerSpendCeilingEnforced?:true|false;
  createRun(input: RunnerDispatchRequest): Promise<{ jobId: string; pullRequest?: number }>;
  /** Recover only a job ID already stored by the trusted worker. No create. */
  recoverAcceptedRun?(input:RunnerDispatchRequest):Promise<{jobId:string}|null>;
  /** Project-scoped status of an already accepted job. Must never create. */
  readRunResult?(input: { operation:string; jobId:string; repo:string; branch:string; baseSha:string; signal:AbortSignal }):Promise<unknown>;
  /** Read provider-reported cost in micro-USD at a verified billing rate.
   * An absent or mismatched report cannot settle a mission reservation. */
  readRunCost?(operation: string, pullRequest: number, signal: AbortSignal): Promise<unknown>;
  readTerminalCost?(input:{operation:string;jobId:string;repo:string;branch:string;baseSha:string;signal:AbortSignal}):Promise<TerminalRunnerCost>;
  cancelRun(operation: string, signal: AbortSignal): Promise<void>;
  /** Explicit owner stop for a durably accepted job; no forecast or implicit timeout. */
  stopAcceptedRun?(operation:string,jobId:string,signal:AbortSignal):Promise<"cancelled"|"done"|"error"|"archived">;
  inspectPullRequest(repo: string, pr: number, signal: AbortSignal): Promise<unknown>;
  reviewCommit(input: { diff: string; sha: string; signal: AbortSignal }): Promise<"APPROVED" | "CHANGES_REQUESTED">;
}

const runnerCostReport = z.strictObject({
  operation: z.string().uuid(),
  pullRequest: z.number().int().positive().safe(),
  actualMicrousd: z.number().int().nonnegative().safe(),
  billingReferenceHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
/** Settlement may record an already-incurred, authenticated overrun. This
 * does not grant dispatch: the original ceiling remains in its intent. */
export function verifiedRunnerCostReport(raw:unknown, operation:string, pullRequest:number, ceiling:number, recordAuthenticatedOverrun=false){
  const report=runnerCostReport.safeParse(raw);
  if(!report.success||report.data.operation!==operation||report.data.pullRequest!==pullRequest||
    (report.data.actualMicrousd>ceiling&&!(recordAuthenticatedOverrun&&report.data.billingReferenceHash)))
    throw Error("RUNNER_COST_UNCONFIRMED");
  return report.data;
}
export function verifiedRunnerCost(raw:unknown,operation:string,pullRequest:number,ceiling:number){
  return verifiedRunnerCostReport(raw,operation,pullRequest,ceiling).actualMicrousd;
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
  reconcile(operation: string, receiptHash: string | null, db?: AuthSql) {
    return this.gate.reconcile(operation, receiptHash, db);
  }

  async start(request: RunnerJob, signal: AbortSignal) {
    if(this.transport.providerSpendCeilingEnforced!==true)throw Error("RUNNER_PROVIDER_CAP_UNAVAILABLE");
    const created = await this.transport.createRun({
      repo: request.repo, branch: request.branch, baseSha: request.baseSha,
      objective: request.objective, files: request.files, operation: request.operation, ceilingMicrousd:request.ceiling, signal,
    });
    const jobId = z.string().min(1).max(200).parse(created.jobId);
    const pullRequest = created.pullRequest !== undefined
      ? z.number().int().positive().safe().parse(created.pullRequest) : undefined;
    return { jobId, pullRequest };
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
 * status message or configured toggle. This status is safe to expose to owner UI.
 *
 * Owner decision, 2026-12-14 (audit bloco 3/5): the earlier product policy
 * that prohibited autonomous in-app dispatch (AUTONOMOUS_DISPATCH_PROHIBITED)
 * is superseded — the Blueprint's autonomy is restored behind the durable
 * capability gate and the homologation flag. What still blocks composition
 * by default is the runtime contract: no transport is homologated and bound,
 * so the honest state stays BLOCKED/RUNTIME_CONTRACT_NOT_VERIFIED until a
 * verified transport and the flag are both present in the environment. */
export const netlifyRunnerCapability=Object.freeze({
  provider:"NETLIFY_AGENT_RUNNER" as const,agent:"CLAUDE_CODE" as const,
  state:"BLOCKED" as const,reason:"RUNTIME_CONTRACT_NOT_VERIFIED" as const,
  operatorLaunch:"EXPLICIT_PER_TASK" as const,automatedObservation:"READ_ONLY_KNOWN_AUTHORIZED_RUN" as const,
  supportedOperatorSurfaces:["NETLIFY_DASHBOARD","NETLIFY_CLI"] as const,
});

const runnerConfig=z.object({
  repository:z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  allowedFiles:z.array(z.string().max(240).regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/)).min(1).max(48),
}).strict();

/** Trusted server-side composition of the autonomous Runner adapter.
 *
 * Every condition is required; any absence is the honest disabled state
 * (null), never a partial or fake adapter:
 * - the homologation flag AION_RUNNER_HOMOLOGATED=1 (owner decision
 *   2026-12-14 restored autonomy behind this flag; default off everywhere);
 * - an authorized scope: exactly one repository and its allowed files,
 *   the same controls the operator plan enforces manually;
 * - the deployment's own attestations that runs are isolated, use
 *   temporary credentials and a restricted network (production secrets
 *   are never available — the adapter hard-codes that to false);
 * - a durable capability gate over the runtime pool (one-use
 *   authorization + reconciliation in audit_events);
 * - a transport supplied by the trusted hosted layer. None is bound by
 *   default: Netlify documents no verifiable in-app execution contract,
 *   so composition stays null until one is homologated and injected. */
export function composeCodeRunner(rt: Runtime, env: Record<string,string|undefined> = process.env,
  transport?: RunnerTransport): Runner|null {
  if(env.AION_RUNNER_HOMOLOGATED!=="1"||!rt.authPool||!transport)return null;
  if(env.AION_RUNNER_ISOLATED!=="1"||env.AION_RUNNER_TEMPORARY_CREDENTIALS!=="1"||
    env.AION_RUNNER_RESTRICTED_NETWORK!=="1")return null;
  let allowedFiles:unknown;
  try{ allowedFiles=JSON.parse(env.AION_RUNNER_ALLOWED_FILES??""); }catch{ return null; }
  const config=runnerConfig.safeParse({repository:env.AION_RUNNER_REPOSITORY,allowedFiles});
  if(!config.success)return null;
  return new TransportRunner(
    {repository:config.data.repository,allowedFiles:config.data.allowedFiles,
      isolated:true,temporaryCredentials:true,restrictedNetwork:true},
    createPostgresCapabilityGate(rt.authPool),transport);
}

export function runnerDispatchAvailability(rt:Runtime,env:Record<string,string|undefined>,transport?:RunnerTransport){
  const runner=composeCodeRunner(rt,env,transport);
  if(!runner||!transport?.readRunCost||!transport.readRunResult)return {runner:null,reason:netlifyRunnerUnavailable} as const;
  // A reservation controls admission but is not a provider-enforced cap.
  if(transport.providerSpendCeilingEnforced!==true)return {runner:null,reason:"RUNNER_PROVIDER_CAP_UNAVAILABLE"} as const;
  return {runner,reason:null} as const;
}
