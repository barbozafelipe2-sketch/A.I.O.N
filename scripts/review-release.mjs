import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { digestDirectory, verifyPublication } from "./release-contract.mjs";

const sha=z.string().regex(/^[a-f0-9]{40}$/),digest=z.string().regex(/^[a-f0-9]{64}$/);
const id=z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const evidenceSchema=z.object({siteId:id,deployId:id,context:z.literal("production"),commitSha:sha}).strict();
const stampSchema=z.object({version:z.literal(1),commitSha:sha,assetsSha256:digest,migrationsSha256:digest}).strict();
async function smallJson(file){
  const info=await lstat(file);
  if(!info.isFile()||info.size>16384)throw Error("INVALID_RELEASE_EVIDENCE_FILE");
  const bytes=await readFile(file);
  if(bytes.length!==info.size)throw Error("RELEASE_EVIDENCE_CHANGED");
  return JSON.parse(bytes.toString("utf8"));
}

async function main(){
  const [seal,site,deploy,evidenceFile,assetsDir,bundle,digestExpected,...extra]=process.argv.slice(2);
  if(extra.length||!evidenceFile||!assetsDir||Boolean(bundle)!==Boolean(digestExpected))
    throw Error("USAGE_RELEASE_REVIEW");
  const expectedSeal=digest.parse(seal),siteId=id.parse(site),deployId=id.parse(deploy);
  const evidence=evidenceSchema.parse(await smallJson(evidenceFile));
  const publicStamp=stampSchema.parse(await smallJson(join(assetsDir,"aion-release.json")));
  const observedAssetsSha256=await digestDirectory(assetsDir,{exclude:["aion-release.json"]});
  const verified=verifyPublication({expectedSeal,siteId,deployId,observation:{
    ...evidence,providerCommitSha:evidence.commitSha,publicStamp,observedAssetsSha256,
  }});
  let verifiedFunctionsSha256=null;
  if(bundle&&digestExpected){
    const anchoredBundle=digest.parse(digestExpected);
    const measured=await digestDirectory(bundle);
    if(measured!==anchoredBundle)throw Error("PUBLISHED_FUNCTIONS_DIGEST_MISMATCH");
    verifiedFunctionsSha256=measured;
  }
  return {status:verifiedFunctionsSha256?"LOCAL_STATIC_AND_FUNCTIONS_EVIDENCE_MATCH":"LOCAL_STATIC_EVIDENCE_MATCH",
    ...verified,verifiedFunctionsSha256,liveVerification:false,dispatchEnabled:false};
}
try{console.log(JSON.stringify(await main()));}
catch(error){
  console.error(error instanceof Error&&/^[A-Z_]{3,80}$/.test(error.message)?error.message:"INVALID_RELEASE_EVIDENCE");
  process.exitCode=1;
}
