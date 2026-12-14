import { lstat, readFile } from "node:fs/promises";
import { evaluatePhase10, reviewPhase10Approval } from "./phase10-gate.mjs";
async function json(path){
  const s=await lstat(path);
  if(!s.isFile()||s.size>262144)throw Error("INVALID_PHASE10_FILE");
  const b=await readFile(path);
  if(b.length!==s.size)throw Error("PHASE10_FILE_CHANGED");
  return JSON.parse(b.toString("utf8"));
}
try{
  const [main,file,site,approval,...extra]=process.argv.slice(2);
  if(!main||!file||extra.length||Boolean(site)!==Boolean(approval))throw Error("USAGE_PHASE10_REVIEW");
  const nowMs=Date.now(),review=evaluatePhase10(await json(file),{currentMain:main,nowMs});
  const result=approval?{...review,ownerReview:reviewPhase10Approval(review,await json(approval),{currentMain:main,siteId:site,nowMs})}:review;
  console.log(JSON.stringify(result,null,2));
  if(review.status!=="READY_FOR_MANUAL_OWNER_REVIEW"||(approval&&result.ownerReview.status!=="READY_FOR_MANUAL_PUBLICATION_RECHECK"))process.exitCode=1;
}catch{console.error("PHASE10_REVIEW_FAILED");process.exitCode=1;}
