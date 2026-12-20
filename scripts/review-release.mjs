import { readBoundedEvidenceJson } from "./read-bounded-evidence.mjs";
import { join } from "node:path";
import { z } from "zod";
import { digestDirectory, verifyPublication } from "./release-contract.mjs";

const sha=z.string().regex(/^[a-f0-9]{40}$/),digest=z.string().regex(/^[a-f0-9]{64}$/);
const id=z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const evidenceSchema=z.object({siteId:id,deployId:id,context:z.literal("production"),commitSha:sha}).strict();
const stampSchema=z.object({version:z.literal(1),commitSha:sha,assetsSha256:digest,migrationsSha256:digest}).strict();
const smallJson = (file) => readBoundedEvidenceJson(file, 16384);

async function main(){
  const [seal,site,deploy,evidenceFile,assetsDir,bundle,digestExpected,...extra]=process.argv.slice(2);
  if(extra.length||!evidenceFile||!assetsDir||!bundle||!digestExpected)
    throw Error("USAGE_RELEASE_REVIEW");
  const expectedSeal=digest.parse(seal),siteId=id.parse(site),deployId=id.parse(deploy);
  const evidence=evidenceSchema.parse(await smallJson(evidenceFile));
  const publicStamp=stampSchema.parse(await smallJson(join(assetsDir,"aion-release.json")));
  const observedAssetsSha256=await digestDirectory(assetsDir,{exclude:["aion-release.json"]});
  const verified=verifyPublication({expectedSeal,siteId,deployId,observation:{
    ...evidence,providerCommitSha:evidence.commitSha,publicStamp,observedAssetsSha256,
  }});
  const anchoredBundle=digest.parse(digestExpected);
  const verifiedFunctionsSha256=await digestDirectory(bundle);
  if(verifiedFunctionsSha256!==anchoredBundle)throw Error("PUBLISHED_FUNCTIONS_DIGEST_MISMATCH");
  return {status:"LOCAL_STATIC_AND_FUNCTIONS_EVIDENCE_MATCH",
    ...verified,verifiedFunctionsSha256,liveVerification:false,dispatchEnabled:false};
}
try{console.log(JSON.stringify(await main()));}
catch(error){
  console.error(error instanceof Error&&/^[A-Z_]{3,80}$/.test(error.message)?error.message:"INVALID_RELEASE_EVIDENCE");
  process.exitCode=1;
}
