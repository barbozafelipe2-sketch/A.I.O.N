import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { terminalRunnerCostSchema, type RunnerDispatchRequest, type RunnerTransport } from "./netlify-runner.js";

/** Hosted-layer transport for the Agent Runner: the A.I.O.N. side of the
 * private worker in workers/netlify-agent-runner (contract:
 * docs/core-runner-worker-contract.md).
 *
 * The worker is a standalone process on a private host that runs the
 * official Netlify CLI through fixed argv calls only. This client is
 * the only A.I.O.N. component that talks to it: every request is
 * HMAC-signed with a shared secret held in server env on both sides,
 * and every response signature is verified before the payload is
 * trusted. The capability gate still authorizes first — runBound only
 * invokes a transport after authorizeOnce succeeds — and the worker
 * adds its own durable dispatch intent before any agents:create, so a
 * create is never issued twice for one operation.
 *
 * Honest limits, by construction:
 * - createRun returns the real job ID as soon as the worker's CLI call
 *   is accepted; it never waits for a pull request, so the mission
 *   persists the ID and finishes later through readRunResult/recovery.
 * - readRunCost only returns a value when the worker holds verifiable
 *   billing evidence for the job; otherwise it throws
 *   RUNNER_COST_PENDING. Cost is never reported as zero, and neither
 *   an estimate nor a timeout acts as a provider spending cap. A.I.O.N.
 *   verifies receipts and tracks the accounting reservation separately.
 * - inspectPullRequest/reviewCommit resolve their context (operation,
 *   job, branch, base) from runs this process created or recovered via
 *   readRunResult; without that context they fail closed instead of
 *   guessing an operation for a pull request or a commit.
 */

const workerConfig = z.object({
  url: z.string().url().refine((value) => {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname));
  }),
  secret: z.string().min(32),
  project: z.string().uuid(),
  model: z.string().max(100).regex(/^(?:claude-[a-z0-9.-]*(?:sonnet|opus)[a-z0-9.-]*|gpt-[0-9][a-z0-9.-]*)$/),
}).strict();

type WorkerConfig = z.infer<typeof workerConfig>;

interface RunContext {
  operation: string; jobId: string; repo: string; branch: string; baseSha: string;
  files: readonly string[]; pullRequest?: number; reviewedSha?: string;
}

const costReport = z.object({
  operation: z.string().uuid(),
  pullRequest: z.number().int().positive().safe(),
  actualMicrousd: z.number().int().nonnegative().safe(),
  billingReference: z.string().min(1).max(200).refine(value=>value.trim().length>0),
  accuracy: z.literal("REPORTED"),
}).strict();

const errorCode = /^[A-Z][A-Z0-9_]{2,60}$/;
// The largest legitimate method is inspect: a 250,000 UTF-16-unit diff
// (up to six JSON-escaped bytes per unit), 48 paths, and small metadata.
const MAX_WORKER_RESPONSE_BYTES = 2 * 1024 * 1024;

async function boundedWorkerResponse(response:Response):Promise<Buffer>{
  const body=response.body;
  if(!body)throw Error("RUNNER_WORKER_RESPONSE_INVALID");
  const reader=body.getReader();
  const chunks:Buffer[]=[];
  let received=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      received+=value.byteLength;
      if(received>MAX_WORKER_RESPONSE_BYTES){
        await reader.cancel().catch(()=>undefined);
        throw Error("RUNNER_WORKER_RESPONSE_SIZE");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks,received);
  }finally{reader.releaseLock();}
}

export class NetlifyWorkerTransport implements RunnerTransport {
  private readonly config: WorkerConfig;
  private readonly byOperation = new Map<string, RunContext>();
  private readonly byPullRequest = new Map<string, RunContext>();
  private readonly byReviewedSha = new Map<string, RunContext>();

  constructor(config: WorkerConfig) { this.config = config; }
  get selectedModel(){ return this.config.model; }

  private async call(path: string, payload: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const body = Buffer.from(JSON.stringify(payload));
    const timestamp = String(Date.now());
    const requestId = randomUUID();
    const bodyHash = createHash("sha256").update(body).digest("hex");
    const signature = createHmac("sha256", this.config.secret)
      .update(JSON.stringify(["aion-runner-v2","request",timestamp,requestId,"POST",path,this.config.project,this.config.model,bodyHash]))
      .digest("hex");
    const response = await fetch(new URL(path, this.config.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-aion-worker-timestamp": timestamp,
        "x-aion-worker-model": this.config.model,
        "x-aion-worker-request-id": requestId,
        "x-aion-worker-signature": signature,
      },
      body, signal, redirect: "error", cache: "no-store",
    });
    const responseTimestamp = response.headers.get("x-aion-worker-timestamp");
    const responseSignature = response.headers.get("x-aion-worker-signature");
    if (!responseTimestamp || !responseSignature || !/^[a-f0-9]{64}$/.test(responseSignature)) {
      await response.body?.cancel().catch(()=>undefined);
      throw Error("RUNNER_WORKER_UNSIGNED_RESPONSE");
    }
    const signedAt=Number(responseTimestamp);
    if (response.headers.get("x-aion-worker-request-id")!==requestId || !Number.isSafeInteger(signedAt) ||
        Math.abs(Date.now()-signedAt)>300000) {
      await response.body?.cancel().catch(()=>undefined);
      throw Error("RUNNER_WORKER_RESPONSE_SCOPE");
    }
    const raw=await boundedWorkerResponse(response);
    const expected = createHmac("sha256", this.config.secret)
      .update(JSON.stringify(["aion-runner-v2","response",responseTimestamp,requestId,path,this.config.project,
        this.config.model,response.status,bodyHash,createHash("sha256").update(raw).digest("hex")]))
      .digest("hex");
    const a = Buffer.from(expected), b = Buffer.from(responseSignature);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw Error("RUNNER_WORKER_BAD_SIGNATURE");
    let parsed: unknown;
    try { parsed = JSON.parse(raw.toString("utf8")); } catch { throw Error("RUNNER_WORKER_RESPONSE_INVALID"); }
    if (!response.ok) {
      const code = (parsed as { error?: unknown })?.error;
      throw Error(typeof code === "string" && errorCode.test(code) ? code : "RUNNER_WORKER_ERROR");
    }
    return parsed;
  }

  private remember(context: RunContext) {
    this.byOperation.set(context.operation, context);
    if (context.pullRequest !== undefined)
      this.byPullRequest.set(context.repo + "#" + context.pullRequest, context);
    if (context.reviewedSha !== undefined)
      this.byReviewedSha.set(context.reviewedSha, context);
  }

  readonly providerSpendCeilingEnforced=false as const;

  async createRun(input: RunnerDispatchRequest): Promise<{jobId:string;pullRequest?:number}> {
    const payload={operation:input.operation,repo:input.repo,branch:input.branch,baseSha:input.baseSha,
      objective:input.objective,files:[...input.files]};
    const accepted=z.object({operation:z.literal(input.operation),state:z.literal("ACCEPTED"),
      jobId:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/),acceptedAt:z.union([z.number(),z.string()])}).strict()
      .parse(await this.call("/v1/runs",payload,input.signal));
    this.remember({...payload,jobId:accepted.jobId});
    return {jobId:accepted.jobId};
  }

  async recoverAcceptedRun(input: RunnerDispatchRequest):Promise<{jobId:string}|null> {
    const payload={operation:input.operation,repo:input.repo,branch:input.branch,baseSha:input.baseSha,
      objective:input.objective,files:[...input.files]};
    const dispatchDigest=createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const raw=await this.call("/v1/runs/accepted",payload,input.signal);
    const result=z.discriminatedUnion("state",[
      z.object({state:z.literal("PENDING"),operation:z.string().uuid(),dispatchDigest:z.string()}).strict(),
      z.object({state:z.literal("ACCEPTED"),operation:z.string().uuid(),dispatchDigest:z.string(),
        jobId:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/)}).strict(),
    ]).parse(raw);
    if(result.operation!==input.operation||result.dispatchDigest!==dispatchDigest)throw Error("RUNNER_RECOVERY_SCOPE");
    return result.state==="ACCEPTED"?{jobId:result.jobId}:null;
  }

  async readRunResult(input: {
    operation: string; jobId: string; repo: string; branch: string; baseSha: string; signal: AbortSignal;
  }): Promise<unknown> {
    const raw = await this.call("/v1/runs/result", {
      operation: input.operation, jobId: input.jobId,
    }, input.signal) as { state?: unknown; pullRequest?: unknown; reviewedSha?: unknown; billingReferenceHash?: unknown };
    if (raw?.state !== "done") {
      throw Error(raw?.state === "running" ? "RUNNER_JOB_RUNNING" : "RUNNER_JOB_NOT_DONE");
    }
    if(typeof raw.billingReferenceHash!=="string"||!/^[a-f0-9]{64}$/.test(raw.billingReferenceHash))
      throw Error("RUNNER_COST_PENDING");
    // Remaining fields are validated by the caller (mission runtime); it
    // applies the strict finishedRunnerJob schema and scope checks.
    this.remember({
      operation: input.operation, jobId: input.jobId, repo: input.repo,
      branch: input.branch, baseSha: input.baseSha, files: [],
      pullRequest: typeof raw.pullRequest === "number" ? raw.pullRequest : undefined,
      reviewedSha: typeof raw.reviewedSha === "string" ? raw.reviewedSha : undefined,
    });
    return raw;
  }

  async readRunCost(operation: string, pullRequest: number, signal: AbortSignal): Promise<unknown> {
    const context = this.byOperation.get(operation);
    if (!context) throw Error("RUNNER_COST_CONTEXT_MISSING");
    const raw = await this.call("/v1/runs/cost", {
      operation, jobId: context.jobId, pullRequest,
    }, signal);
    const report=costReport.parse(raw);
    if(report.operation!==operation||report.pullRequest!==pullRequest)throw Error("RUNNER_COST_SCOPE");
    // Store only the digest of the signed provider billing reference.
    return {operation:report.operation,pullRequest:report.pullRequest,actualMicrousd:report.actualMicrousd,
      billingReferenceHash:createHash("sha256").update(report.billingReference,"utf8").digest("hex")};
  }

  async readTerminalCost(input:{operation:string;jobId:string;repo:string;branch:string;baseSha:string;signal:AbortSignal}){
    const proof=terminalRunnerCostSchema.parse(await this.call("/v1/runs/terminal-cost",{
      operation:input.operation,jobId:input.jobId,
    },input.signal));
    if(proof.operation!==input.operation||proof.jobId!==input.jobId||proof.repo!==input.repo||
      proof.branch!==input.branch||proof.baseSha!==input.baseSha)throw Error("RUNNER_COST_SCOPE");
    return proof;
  }

  async cancelRun(operation: string, signal: AbortSignal): Promise<void> {
    const context = this.byOperation.get(operation);
    if (!context) throw Error("RUNNER_CANCEL_UNCONFIRMED");
    await this.stopAcceptedRun(operation, context.jobId, signal);
  }

  async stopAcceptedRun(operation: string, jobId: string, signal: AbortSignal) {
    const raw = await this.call("/v1/runs/stop", { operation, jobId }, signal);
    const stopped = z.object({operation:z.string().uuid(),jobId:z.string(),
      providerState:z.enum(["cancelled","done","error","archived"])}).strict().parse(raw);
    if (stopped.operation !== operation || stopped.jobId !== jobId) throw Error("RUNNER_CANCEL_SCOPE");
    return stopped.providerState;
  }

  async inspectPullRequest(repo: string, pr: number, signal: AbortSignal): Promise<unknown> {
    const context = this.byPullRequest.get(repo + "#" + pr);
    if (!context) throw Error("RUNNER_INSPECT_CONTEXT_MISSING");
    // Raw proof for the caller's strict schema: scope, linear history
    // and file evidence are verified worker-side against GitHub refs.
    // The worker also reads exact-head checks from the configured workflow;
    // it never dispatches or reruns CI.
    return this.call("/v1/runs/inspect", {
      operation: context.operation, jobId: context.jobId, pullRequest: pr,
    }, signal);
  }

  async reviewCommit(input: { diff: string; sha: string; signal: AbortSignal }): Promise<"APPROVED" | "CHANGES_REQUESTED"> {
    const context = this.byReviewedSha.get(input.sha);
    if (!context) throw Error("RUNNER_REVIEW_CONTEXT_MISSING");
    const raw = await this.call("/v1/runs/review", {
      operation: context.operation, jobId: context.jobId, sha: input.sha,
      diffHash: createHash("sha256").update(input.diff).digest("hex"),
    }, input.signal) as { review?: unknown };
    // Deterministic scope review (see the contract doc): the verdict
    // covers exactly the verified diff for this head, nothing more.
    if (raw?.review === "APPROVED" || raw?.review === "CHANGES_REQUESTED") return raw.review;
    throw Error("RUNNER_WORKER_RESPONSE_INVALID");
  }
}

/** Configured exact models; no model aliases are synthesized and no provider
 * fallback is automatic. The older single-model setting remains the
 * recovery default exclusively for operations admitted before model pinning. */
export function configuredRunnerModels(env:Record<string,string|undefined> = process.env):string[]{
  const primary=workerConfig.shape.model.safeParse(env.AION_RUNNER_MODEL);
  if(!primary.success)return [];
  const additional=[env.AION_RUNNER_SONNET_MODEL,env.AION_RUNNER_OPUS_MODEL];
  if(additional.some((model,index)=>model!==undefined&&(!workerConfig.shape.model.safeParse(model).success||
    !model.includes(index===0?"sonnet":"opus"))))return [];
  const models=[...new Set([primary.data,...additional.filter((model):model is string=>model!==undefined)])];
  if(["sonnet","opus"].some(kind=>models.filter(model=>model.includes(kind)).length>1))return [];
  return models;
}

/** Bind an exact model to an authenticated worker connection. A persisted
 * model that's no longer configured fails closed; recovery must never
 * silently substitute another model, even when the UI selection changed. */
export function createNetlifyWorkerTransport(
  env: Record<string, string | undefined> = process.env,
  selectedModel?:string,
): RunnerTransport | null {
  const models=configuredRunnerModels(env);
  const model=selectedModel??env.AION_RUNNER_MODEL;
  if(!model||!models.includes(model))return null;
  const parsed = workerConfig.safeParse({
    url: env.AION_RUNNER_WORKER_URL,
    secret: env.AION_RUNNER_WORKER_SECRET,
    project: env.AION_RUNNER_PROJECT_ID,
    model,
  });
  if (!parsed.success) return null;
  return new NetlifyWorkerTransport(parsed.data);
}
