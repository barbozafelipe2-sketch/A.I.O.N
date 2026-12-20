import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { measureRelease, releaseDigest, verifyPublication, rollbackPlanDigest, reviewRollback } from "../../scripts/release-contract.mjs";

describe("release seals and rollback review", () => {
  it("checks exact bytes/SHA and blocks stale, unapproved and schema-divergent rollback", async () => {
    const root = await mkdtemp(join(tmpdir(),"aion-release-"));
    try {
      const assetsDir=join(root,"assets"), migrationsDir=join(root,"migrations");
      await mkdir(assetsDir); await mkdir(migrationsDir);
      await writeFile(join(assetsDir,"index.html"),"first");
      await writeFile(join(migrationsDir,"0000.sql"),"SELECT 1;");
      const siteId="site";
      const seal=(commitSha) => measureRelease({commitSha,assetsDir,migrationsDir});
      const before=await seal("a".repeat(40));
      await writeFile(join(assetsDir,"aion-release.json"),"excluded from seal");
      expect(await seal("a".repeat(40))).toEqual(before);
      await writeFile(join(assetsDir,"index.html"),"second");
      const after=await seal("b".repeat(40));
      expect(after.assetsSha256).not.toBe(before.assetsSha256);
      const observation=(r, deployId) => ({
        siteId,deployId,context:"production",publicStamp:r,providerCommitSha:r.commitSha,observedAssetsSha256:r.assetsSha256,
      });
      const observed=observation(after,"new");
      const check=(o) => verifyPublication({siteId,deployId:"new",expectedSeal:releaseDigest(after),observation:o});
      const current=check(observed);
      const target=verifyPublication({siteId,deployId:"old",expectedSeal:releaseDigest(before),observation:observation(before,"old")});
      expect(()=>check({...observed,observedAssetsSha256:before.assetsSha256})).toThrow("PUBLISHED_RELEASE_DIGEST_MISMATCH");
      expect(()=>check({...observed,providerCommitSha:before.commitSha})).toThrow("PUBLISHED_RELEASE_DIGEST_MISMATCH");
      expect(()=>check({...observed,deployId:"old"})).toThrow("PUBLISHED_DEPLOY_ID_MISMATCH");
      const plan={ownerId:"owner",current,target,expiresMs:100};
      const approval={ownerId:"owner",planSha256:rollbackPlanDigest(plan),revoked:false};
      expect(reviewRollback(plan,approval,current,99).status).toBe("READY_FOR_MANUAL_OPERATOR_REVIEW");
      expect(reviewRollback(plan,approval,current,100).status).toBe("BLOCKED_AUTHORIZATION");
      expect(reviewRollback(plan,{...approval,revoked:true},current,99).status).toBe("BLOCKED_AUTHORIZATION");
      expect(reviewRollback(plan,approval,target,99).status).toBe("BLOCKED_BASELINE_CHANGED");
      const modified={...target,migrationsSha256:"c".repeat(64)};
      const drift={...plan,target:{...modified,seal:releaseDigest(modified)}};
      expect(reviewRollback(drift,{...approval,planSha256:rollbackPlanDigest(drift)},current,99).status).toBe("BLOCKED_SCHEMA_REVIEW_REQUIRED");
    } finally { await rm(root,{recursive:true,force:true}); }
  });
});

import {evaluatePhase10,phase10Checks,reviewPhase10Approval} from "../../scripts/phase10-gate.mjs";

describe("Phase 10 integrated release gate",()=>{
  const commitSha="a".repeat(40), digest="b".repeat(64);
  const startedAt="2026-12-10T00:00:00.000Z",endedAt="2026-12-13T00:00:00.000Z",nowMs=Date.parse(endedAt);
  const release={version:1,commitSha,assetsSha256:digest,migrationsSha256:digest};
  const candidateEnvironment={siteId:"private-site",deployId:"private-deploy",databaseId:"private-db",configSha256:digest,migrationsSha256:digest};
  const functions={commitSha,siteId:candidateEnvironment.siteId,deployId:candidateEnvironment.deployId,expectedSha256:digest,observedSha256:digest,artifactRef:"fixture artifact",evidenceRef:"fixture evidence",evidenceSha256:digest};
  const performancePolicy={minSamples:20,admissionP95MaxMs:2000,firstTextP95MaxMs:10000,queueP95MaxMs:60000,completionP95MaxMs:120000,availabilityMinBps:9900};
  const evidence={commitSha,execution:{...candidateEnvironment,executionId:"fixture-execution"},status:"PASS",environment:"PRIVATE_HOSTED",evidenceRef:"synthetic evidence only",evidenceSha256:digest,responsible:"fixture",startedAt,endedAt};
  const fixture=()=>({version:2,release,candidateEnvironment,functions:{...functions},performancePolicy:{...performancePolicy},expectedSeal:releaseDigest(release),ci:{commitSha,runId:"123",conclusion:"success",evidenceSha256:digest},
    chapters:Array.from({length:20},(_,i)=>({chapter:i+1,...evidence})),
    checks:phase10Checks.map(key=>({...evidence,key,environment:key==="physical_safari"?"PHYSICAL_DEVICE":"PRIVATE_HOSTED",
      metrics:{...(key==="restore"?{postgresVerified:true,blobsVerified:true,journalVerified:true,revocationsVerified:true,dispatchEnabled:false,pendingReviewCount:0,restoreTargetSiteId:"restore-site",restoreTargetDatabaseId:"restore-db"}:{}),samples:25,admissionP95Ms:500,firstTextP95Ms:2000,queueP95Ms:1000,completionP95Ms:5000,availabilityBps:9999,durationSeconds:259200,interruptions:10,duplicateEffects:0,unauthorizedModelCalls:0,unresolvedCritical:0,unreconciledCosts:0}}))});
  const review=(data)=>evaluatePhase10(data,{currentMain:commitSha,nowMs});
  it("requires exact current SHA, seal, CI, all chapters and checks",()=>{
    const data=fixture();
    expect(review(data).status).toBe("READY_FOR_MANUAL_OWNER_REVIEW");
    expect(review({...data,expectedSeal:"c".repeat(64)}).blockers).toContain("RELEASE_SEAL_MISMATCH");
    expect(review({...data,ci:{...data.ci,commitSha:"c".repeat(40)}}).blockers).toContain("CI_SHA_MISMATCH");
    expect(evaluatePhase10(data,{currentMain:"c".repeat(40),nowMs}).blockers).toContain("MAIN_CHANGED");
    data.chapters[19].chapter=1;
    expect(review(data).blockers).toContain("CHAPTERS_INCOMPLETE");
  });
  it("blocks missing backend bytes, foreign deployment and foreign schema",()=>{
    const data=fixture();
    expect(review({...data,version:1}).status).toBe("BLOCKED_INVALID_EVIDENCE");
    expect(review({...data,functions:undefined}).status).toBe("BLOCKED_INVALID_EVIDENCE");
    expect(review({...data,functions:{...data.functions,observedSha256:"c".repeat(64)}}).blockers).toContain("FUNCTIONS_EVIDENCE_MISMATCH");
    expect(review({...data,candidateEnvironment:{...candidateEnvironment,migrationsSha256:"c".repeat(64)}}).blockers).toContain("HOSTED_SCHEMA_MISMATCH");
    const item=data.checks.find(x=>x.key==="app_closed");
    item.execution={...item.execution,deployId:"wrong-deploy"};
    expect(review(data).blockers).toContain("app_closed:ENVIRONMENT_MISMATCH");
    item.execution=undefined;
    expect(review(data).blockers).toContain("app_closed:ENVIRONMENT_MISMATCH");
  });
  it("blocks performance without adequate sample, latency and availability evidence",()=>{
    const data=fixture(),metrics=data.checks.find(x=>x.key==="operation_72h").metrics;
    metrics.samples=19;metrics.queueP95Ms=60001;metrics.availabilityBps=9899;
    expect(review(data).blockers).toContain("operation_72h:PERFORMANCE_PROOF_REQUIRED");
    metrics.samples=20;metrics.queueP95Ms=60000;metrics.availabilityBps=9900;
    expect(review(data).blockers).not.toContain("operation_72h:PERFORMANCE_PROOF_REQUIRED");
  });
  it("rejects a restore targeting the candidate site or database",()=>{
    const data=fixture(),metrics=data.checks.find(x=>x.key==="restore").metrics;
    metrics.restoreTargetDatabaseId=candidateEnvironment.databaseId;
    expect(review(data).blockers).toContain("restore:ISOLATED_RESTORE_INCOMPLETE");
    metrics.restoreTargetDatabaseId="isolated-db";metrics.restoreTargetSiteId=candidateEnvironment.siteId;
    expect(review(data).blockers).toContain("restore:ISOLATED_RESTORE_INCOMPLETE");
  });
  it("blocks simulated proof, incomplete duration, duplicate effects and NOT_RUN",()=>{
    const data=fixture();
    data.checks.find(x=>x.key==="app_closed").environment="LOCAL";
    data.checks.find(x=>x.key==="idle_24h").metrics.unauthorizedModelCalls=1;
    data.checks.find(x=>x.key==="operation_72h").metrics.durationSeconds=100;
    data.checks.find(x=>x.key==="interruptions").metrics.interruptions=9;
    data.checks.find(x=>x.key==="restore").metrics.duplicateEffects=1;
    data.checks.find(x=>x.key==="physical_safari").status="NOT_RUN";
    expect(review(data).blockers).toEqual(expect.arrayContaining(["app_closed:HOSTED_REQUIRED","idle_24h:IDLE_PROOF_REQUIRED","operation_72h:SOAK_PROOF_REQUIRED","interruptions:TEN_INTERRUPTION_PROOFS_REQUIRED","restore:ZERO_DUPLICATES_REQUIRED","physical_safari:EVIDENCE_NOT_ACCEPTED"]));
  });
  it.each([{postgresVerified:false},{blobsVerified:false},{journalVerified:false},{revocationsVerified:false},
    {dispatchEnabled:true},{pendingReviewCount:1},{dispatchEnabled:undefined}])("rejects unsafe restore evidence %j",change=>{
    const data=fixture();
    Object.assign(data.checks.find(x=>x.key==="restore").metrics,change);
    expect(review(data).blockers).toContain("restore:ISOLATED_RESTORE_INCOMPLETE");
  });
  it("binds separate owner review to exact evidence without authorizing automatic publication",()=>{
    const result=review(fixture());
    const approval={candidate:commitSha,seal:result.seal,evidenceDigest:result.evidenceDigest,siteId:"site",expiresAt:"2026-12-14T00:00:00.000Z",decision:"APPROVE_PUBLICATION",revoked:false};
    const context={currentMain:commitSha,siteId:"site",nowMs};
    expect(reviewPhase10Approval(result,approval,context)).toMatchObject({status:"READY_FOR_MANUAL_PUBLICATION_RECHECK",publicationAuthorized:false});
    expect(reviewPhase10Approval(result,{...approval,evidenceDigest:digest},context).status).toBe("BLOCKED_APPROVAL_OR_BASELINE");
    expect(reviewPhase10Approval(result,approval,{...context,currentMain:"c".repeat(40)}).status).toBe("BLOCKED_APPROVAL_OR_BASELINE");
    expect(reviewPhase10Approval(result,approval,{...context,nowMs:Date.parse(approval.expiresAt)}).status).toBe("BLOCKED_APPROVAL_OR_BASELINE");
  });
});
