import { createHash } from "node:crypto";
import { z } from "zod";
import { releaseDigest } from "./release-contract.mjs";

const sha=z.string().regex(/^[a-f0-9]{40}$/);
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const reference=z.string().trim().min(1).max(500);
const instant=z.string().datetime();
const id=z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const deployment=z.object({siteId:id,deployId:id,databaseId:id,
  configSha256:digest,migrationsSha256:digest}).strict();
const execution=deployment.extend({executionId:id}).strict();
const performancePolicy=z.object({minSamples:z.number().int().min(20).safe(),
  admissionP95MaxMs:z.number().int().positive().safe(),firstTextP95MaxMs:z.number().int().positive().safe(),
  queueP95MaxMs:z.number().int().positive().safe(),completionP95MaxMs:z.number().int().positive().safe(),
  availabilityMinBps:z.number().int().min(1).max(10000)}).strict();
const stamp=z.object({version:z.literal(1),commitSha:sha,assetsSha256:digest,migrationsSha256:digest}).strict();
export const phase10Checks=Object.freeze([
  "google_login","long_mission","interleaved_missions","app_closed",
  "interruptions","idle_24h","operation_72h","live_integrations",
  "restore","physical_safari","security_and_cost","accessibility","rollback_rehearsal",
]);
const evidence=z.object({
  commitSha:sha,status:z.enum(["PASS","FAIL","NOT_RUN","BLOCKED"]),
  environment:z.enum(["LOCAL","PRIVATE_HOSTED","PHYSICAL_DEVICE"]),
  evidenceRef:reference, evidenceSha256:digest, responsible:reference,
  startedAt:instant, endedAt:instant, execution:execution.optional(),
  metrics:z.object({postgresVerified:z.boolean().optional(),blobsVerified:z.boolean().optional(),
    journalVerified:z.boolean().optional(),revocationsVerified:z.boolean().optional(),dispatchEnabled:z.boolean().optional(),
    pendingReviewCount:z.number().int().nonnegative().optional(),durationSeconds:z.number().int().nonnegative().optional(),interruptions:z.number().int().nonnegative().optional(),
    duplicateEffects:z.number().int().nonnegative().optional(),unauthorizedModelCalls:z.number().int().nonnegative().optional(),
    unresolvedCritical:z.number().int().nonnegative().optional(),unreconciledCosts:z.number().int().nonnegative().optional(),
    restoreTargetSiteId:id.optional(),restoreTargetDatabaseId:id.optional(),
    samples:z.number().int().nonnegative().safe().optional(),
    admissionP95Ms:z.number().int().nonnegative().safe().optional(),firstTextP95Ms:z.number().int().nonnegative().safe().optional(),
    queueP95Ms:z.number().int().nonnegative().safe().optional(),completionP95Ms:z.number().int().nonnegative().safe().optional(),
    availabilityBps:z.number().int().min(0).max(10000).optional()}).strict().optional(),
}).strict();
const schema=z.object({
  // v1 did not require backend or deployment evidence; it cannot authorize v2.
  version:z.literal(2),release:stamp,expectedSeal:digest,candidateEnvironment:deployment,
  functions:z.object({commitSha:sha,siteId:id,deployId:id,expectedSha256:digest,observedSha256:digest,
    artifactRef:reference,evidenceRef:reference,evidenceSha256:digest}).strict(),
  performancePolicy,
  ci:z.object({commitSha:sha,runId:z.string().regex(/^[1-9][0-9]*$/),conclusion:z.literal("success"),evidenceSha256:digest}).strict(),
  chapters:z.array(z.object({chapter:z.number().int().min(1).max(20),...evidence.shape}).strict()).length(20),
  checks:z.array(z.object({key:z.enum(phase10Checks),...evidence.shape}).strict()).length(phase10Checks.length),
}).strict();
const hosted=new Set(["google_login","long_mission","interleaved_missions","app_closed","interruptions","idle_24h","operation_72h","live_integrations","restore","rollback_rehearsal","security_and_cost"]);
const hash=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ordered=data=>({...data,chapters:[...data.chapters].sort((a,b)=>a.chapter-b.chapter),checks:[...data.checks].sort((a,b)=>a.key.localeCompare(b.key))});

/** Evidence review, not authentication of supplied files or owner identity.
 * Never performs deployment or turns on dispatch. No exception can waive a
 * mandatory check. External evidence hashes must be independently verified. */
export function evaluatePhase10(raw,{currentMain,nowMs}){
  const parsed=schema.safeParse(raw);
  if(!parsed.success||!sha.safeParse(currentMain).success||!Number.isSafeInteger(nowMs)||nowMs<=0)
    return {status:"BLOCKED_INVALID_EVIDENCE",blockers:["INVALID_SCHEMA_OR_BASELINE"]};
  const d=ordered(parsed.data), blockers=[];
  const candidate=d.release.commitSha;
  if(candidate!==currentMain)blockers.push("MAIN_CHANGED");
  if(releaseDigest(d.release)!==d.expectedSeal)blockers.push("RELEASE_SEAL_MISMATCH");
  if(d.ci.commitSha!==candidate)blockers.push("CI_SHA_MISMATCH");
  const hostedCandidate=d.candidateEnvironment,f=d.functions;
  if(hostedCandidate.migrationsSha256!==d.release.migrationsSha256)blockers.push("HOSTED_SCHEMA_MISMATCH");
  if(f.commitSha!==candidate||f.siteId!==hostedCandidate.siteId||f.deployId!==hostedCandidate.deployId||
    f.expectedSha256!==f.observedSha256)blockers.push("FUNCTIONS_EVIDENCE_MISMATCH");
  if(new Set(d.chapters.map(x=>x.chapter)).size!==20)blockers.push("CHAPTERS_INCOMPLETE");
  if(new Set(d.checks.map(x=>x.key)).size!==phase10Checks.length)blockers.push("CHECKS_INCOMPLETE");
  for(const item of [...d.chapters,...d.checks]){
    const key="key" in item?item.key:"CHAPTER_"+item.chapter;
    const start=Date.parse(item.startedAt),end=Date.parse(item.endedAt),elapsed=Math.floor((end-start)/1000);
    if(item.commitSha!==candidate||item.status!=="PASS"||!Number.isFinite(elapsed)||elapsed<0||end>nowMs)
      blockers.push(key+":EVIDENCE_NOT_ACCEPTED");
    if(item.environment!=="LOCAL"){
      const e=item.execution;
      if(!e||e.siteId!==hostedCandidate.siteId||e.deployId!==hostedCandidate.deployId||
        e.databaseId!==hostedCandidate.databaseId||e.configSha256!==hostedCandidate.configSha256||
        e.migrationsSha256!==hostedCandidate.migrationsSha256)blockers.push(key+":ENVIRONMENT_MISMATCH");
    }
    if(!("key" in item))continue;
    if(hosted.has(key)&&item.environment!=="PRIVATE_HOSTED")blockers.push(key+":HOSTED_REQUIRED");
    if(key==="physical_safari"&&item.environment!=="PHYSICAL_DEVICE")blockers.push(key+":PHYSICAL_DEVICE_REQUIRED");
    const m=item.metrics??{};
    if(key==="restore"&&(m.postgresVerified!==true||m.blobsVerified!==true||m.journalVerified!==true||
      m.revocationsVerified!==true||m.dispatchEnabled!==false||m.pendingReviewCount!==0||
      !m.restoreTargetSiteId||!m.restoreTargetDatabaseId||m.restoreTargetSiteId===hostedCandidate.siteId||
      m.restoreTargetDatabaseId===hostedCandidate.databaseId))
      blockers.push(key+":ISOLATED_RESTORE_INCOMPLETE");
    if(key==="interruptions"&&(m.interruptions??0)<10)blockers.push(key+":TEN_INTERRUPTION_PROOFS_REQUIRED");
    if(key==="idle_24h"&&(elapsed<86400||(m.durationSeconds??0)<86400||m.unauthorizedModelCalls!==0))blockers.push(key+":IDLE_PROOF_REQUIRED");
    if(key==="operation_72h"&&(elapsed<259200||(m.durationSeconds??0)<259200||m.unresolvedCritical!==0||m.unreconciledCosts!==0||m.unauthorizedModelCalls!==0))
      blockers.push(key+":SOAK_PROOF_REQUIRED");
    if(key==="operation_72h"){
      const p=d.performancePolicy;
      if((m.samples??0)<p.minSamples||m.admissionP95Ms===undefined||m.admissionP95Ms>p.admissionP95MaxMs||
        m.firstTextP95Ms===undefined||m.firstTextP95Ms>p.firstTextP95MaxMs||
        m.queueP95Ms===undefined||m.queueP95Ms>p.queueP95MaxMs||
        m.completionP95Ms===undefined||m.completionP95Ms>p.completionP95MaxMs||
        m.availabilityBps===undefined||m.availabilityBps<p.availabilityMinBps)
        blockers.push(key+":PERFORMANCE_PROOF_REQUIRED");
    }
    if(["interleaved_missions","app_closed","interruptions","operation_72h","restore"].includes(key)&&m.duplicateEffects!==0)
      blockers.push(key+":ZERO_DUPLICATES_REQUIRED");
    if(key==="security_and_cost"&&(m.unresolvedCritical!==0||m.unreconciledCosts!==0))blockers.push(key+":UNRESOLVED_SECURITY_OR_COST");
    if(m.durationSeconds!==undefined&&m.durationSeconds>elapsed)blockers.push(key+":DURATION_EXCEEDS_WINDOW");
  }
  const evidenceDigest=hash(d);
  return {status:blockers.length?"BLOCKED":"READY_FOR_MANUAL_OWNER_REVIEW",candidate,seal:d.expectedSeal,evidenceDigest,blockers,
    liveVerification:false,publicationAuthorized:false};
}

const approvalSchema=z.object({candidate:sha,seal:digest,evidenceDigest:digest,siteId:id,expiresAt:instant,decision:z.literal("APPROVE_PUBLICATION"),revoked:z.literal(false)}).strict();
export function reviewPhase10Approval(review,raw,{currentMain,siteId,nowMs}){
  const a=approvalSchema.safeParse(raw);
  if(review.status!=="READY_FOR_MANUAL_OWNER_REVIEW"||!a.success||!Number.isSafeInteger(nowMs)||
    currentMain!==review.candidate||a.data.candidate!==review.candidate||a.data.seal!==review.seal||
    a.data.evidenceDigest!==review.evidenceDigest||a.data.siteId!==siteId||Date.parse(a.data.expiresAt)<=nowMs)
    return {status:"BLOCKED_APPROVAL_OR_BASELINE",publicationAuthorized:false};
  return {status:"READY_FOR_MANUAL_PUBLICATION_RECHECK",publicationAuthorized:false,
    candidate:review.candidate,siteId,approvalDigest:hash(a.data),requiresIndependentOwnerVerification:true};
}
