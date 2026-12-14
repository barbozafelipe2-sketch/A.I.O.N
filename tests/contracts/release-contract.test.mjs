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
