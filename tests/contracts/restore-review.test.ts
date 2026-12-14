import { describe, expect, it } from "vitest";
import { restoreManifestSha256, reviewIsolatedRestore } from "../../src/server/operations/restore-review.js";

const base={version:1,snapshotId:"backup-1",ownerId:"fixture-owner",sourceSiteId:"fixture-primary",
  cutoffMs:1000,postgresSha256:"a".repeat(64),blobsManifestSha256:"b".repeat(64)};
const anchor={snapshotId:base.snapshotId,ownerId:base.ownerId,sourceSiteId:base.sourceSiteId,
  manifestSha256:restoreManifestSha256(base),targetSiteId:"fixture-restore",reconcileThroughMs:2000};
const observations={targetSiteId:anchor.targetSiteId,postgresSha256:base.postgresSha256,blobsManifestSha256:base.blobsManifestSha256,
  durableJournal:{coveredFromMs:1000,coveredThroughMs:2000,pendingEffectIds:[] as string[]}};

describe("Phase 09 offline backup review",()=>{
  it("does not unlock dispatch even when the isolated restoration evidence agrees",()=>{
    expect(reviewIsolatedRestore(base,anchor,observations)).toEqual({
      status:"READY_FOR_HUMAN_REVIEW",gaps:[],dispatchEnabled:false,
    });
  });
  it("binds cutoff, snapshot, owner and isolated target to the trusted anchor",()=>{
    expect(reviewIsolatedRestore({...base,cutoffMs:999},anchor,observations).gaps).toEqual(["SNAPSHOT_BINDING_MISMATCH"]);
    expect(reviewIsolatedRestore(base,{...anchor,ownerId:"other-owner"},observations).gaps).toEqual(["SNAPSHOT_BINDING_MISMATCH"]);
    expect(reviewIsolatedRestore(base,{...anchor,targetSiteId:base.sourceSiteId},
      {...observations,targetSiteId:base.sourceSiteId}).gaps).toEqual(["TARGET_NOT_ISOLATED"]);
  });
  it("does not treat an old database copy as a complete restore of blobs and later effects",()=>{
    expect(reviewIsolatedRestore(base,anchor,{
      ...observations,blobsManifestSha256:"c".repeat(64),
      durableJournal:{coveredFromMs:1001,coveredThroughMs:1999,pendingEffectIds:["unreconciled"]},
    })).toEqual({
      status:"BLOCKED",gaps:["BLOBS_DIGEST_MISMATCH","JOURNAL_COVERAGE_UNVERIFIED","EFFECTS_UNRECONCILED"],dispatchEnabled:false,
    });
  });
});
