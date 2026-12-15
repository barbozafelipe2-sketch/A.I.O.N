import { z } from "zod";
import { digest,job,runBound,type Gate,type Job } from "../artifacts/capabilities.js";

type RunnerJob=Extract<Job,{kind:"runner"}>;
export interface Runner extends Gate {
  repository:string; allowedFiles:ReadonlySet<string>; isolated:boolean;
  temporaryCredentials:boolean; restrictedNetwork:boolean; productionSecrets:false;
  /** Start the run. Must return { jobId, pullRequest? }. PR may arrive later. */
  start(request:RunnerJob,signal:AbortSignal):Promise<{ jobId:string; pullRequest?:number }>;
  cancel(operation:string):Promise<void>;
  inspectPullRequest(repo:string,pr:number,signal:AbortSignal):Promise<unknown>;
  review(diff:string,sha:string,signal:AbortSignal):Promise<"APPROVED"|"CHANGES_REQUESTED">;
}
const checkEvidence=z.object({workflowId:z.number().int().positive().safe(),runId:z.number().int().positive().safe(),
  attempt:z.number().int().positive().safe(),headSha:z.string().regex(/^[a-f0-9]{40}$/)}).strict();
export function runnerChecksPassed(value:unknown){
  const result=z.object({sha:z.string(),checks:z.literal("PASSED"),checkEvidence}).safeParse(value);
  return result.success&&result.data.sha===result.data.checkEvidence.headSha;
}
const proof=z.object({repo:z.string(),branch:z.string(),resultBranch:z.string().min(1).max(200).optional(),baseSha:z.string(),merged:z.literal(false),
  sha:z.string().regex(/^[a-f0-9]{40}$/),files:z.array(z.string()).min(1).max(48),diff:z.string().min(1).max(250000),
  complete:z.literal(true),checks:z.enum(["PASSED","FAILED","NOT_RUN"]),checkEvidence:checkEvidence.optional()}).strict();

function reviewRequest(input:unknown,adapter:Runner|null){
  const req=job.parse(input);
  if(req.kind!=="runner"||!adapter||req.repo!==adapter.repository||!adapter.isolated||
    !adapter.temporaryCredentials||!adapter.restrictedNetwork||adapter.productionSecrets!==false||
    !req.actions.includes("open-pr")||!req.files.every(p=>adapter.allowedFiles.has(p)))throw Error("RUNNER_DISABLED");
  return {req,adapter};
}
/** Verifies an existing result only. This path cannot authorize or create jobs. */
export async function verifyExistingCodeReview(input:unknown,candidate:Runner|null,jobId:string,pr:number,stop:AbortSignal,
  persistedReview?:"APPROVED"|"CHANGES_REQUESTED"){
  const {req,adapter}=reviewRequest(input,candidate);
  stop.throwIfAborted();
  const result=proof.parse(await adapter.inspectPullRequest(req.repo,pr,stop));
  if(result.repo!==req.repo||result.baseSha!==req.baseSha||result.branch!==req.branch||
    result.files.some(p=>!req.files.includes(p)))throw Error("RUNNER_SCOPE");
  if(result.checkEvidence&&result.checkEvidence.headSha!==result.sha)throw Error("RUNNER_CHECKS_SCOPE");
  stop.throwIfAborted();
  const review=persistedReview??await adapter.review(result.diff,result.sha,stop);
  return {jobId,pr,sha:result.sha,checks:result.checks,review,diffHash:digest(result.diff),
    ...(result.checkEvidence?{checkEvidence:result.checkEvidence}:{}),
    ...(result.resultBranch?{resultBranch:result.resultBranch}:{})};
}

export async function prepareCodeReview(input:unknown,adapter:Runner|null,signal:AbortSignal,
  lifecycle?:{beforeStart:()=>Promise<void>; onAccepted:(jobId:string)=>Promise<void>}){

  const {req,adapter:runner}=reviewRequest(input,adapter);
  return runBound(runner,req,signal,async stop=>{
    let cancellation:Promise<boolean>|undefined;
    const cancel=()=>{cancellation=Promise.resolve().then(()=>runner.cancel(req.operation)).then(()=>true,()=>false);};
    stop.addEventListener("abort",cancel,{once:true});
    const execute=async()=>{
      if(lifecycle)await lifecycle.beforeStart();
      stop.throwIfAborted();
      const started=await runner.start(req,stop);
      const jobId=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/).parse(started.jobId);
      if(lifecycle)await lifecycle.onAccepted(jobId);
      // Accepted job without verified PR: do not return a receiptHash. Throw so
      // runBound reconciles CAPABILITY_RECONCILE_PENDING (null receipt), never
      // CAPABILITY_RECONCILED for a pending-only outcome. jobId is on the error
      // for the caller to persist; never invent a second create.
      if(started.pullRequest===undefined){
        throw Object.assign(Error("RUNNER_JOB_PENDING"),{jobId});
      }
      const pr=z.number().int().positive().safe().parse(started.pullRequest);
      const value=await verifyExistingCodeReview(req,runner,jobId,pr,stop);
      return {value,receiptHash:digest(JSON.stringify(value))};
    };
    const outcome=await execute().then(value=>({ok:true as const,value}),error=>({ok:false as const,error}));
    stop.removeEventListener("abort",cancel);
    if(cancellation && !await cancellation)throw Error("CANCEL_UNCONFIRMED");
    if(!outcome.ok)throw outcome.error;
    return outcome.value;
  });
}
