import { Worker } from "node:worker_threads";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { logEvent } from "../observability/log.js";
import type { ArtifactKind } from "../artifacts/manifest.js";

export const fileLimit=4*1024*1024;
type Result={kind:ArtifactKind;text:string;bytes?:Uint8Array;error?:boolean};
export function codec(kind:ArtifactKind,input:{bytes:Uint8Array}|{value:unknown}):Promise<Result>{
  const major=Number(process.versions.node.split(".")[0]);
  if(!Number.isSafeInteger(major)||major<24){
    logEvent({requestId:randomUUID(),event:"artifact.codec.unavailable",outcome:"blocked",errorCode:"ARTIFACT_NODE_24_REQUIRED"});
    throw Error("ARTIFACT_NODE_24_REQUIRED");
  }
  if("bytes" in input && input.bytes.length>fileLimit)throw Error("FILE_LIMIT");
  return new Promise((resolveResult,reject)=>{
    const worker=new Worker(resolve(process.cwd(),"src/server/files/worker.mjs"),{
      workerData:{kind,...input},env:{},execArgv:[],
      resourceLimits:{maxOldGenerationSizeMb:192,maxYoungGenerationSizeMb:24,stackSizeMb:4},
    });
    let finished=false;
    const finish=(result?:Result)=>{
      if(finished)return;
      finished=true;
      clearTimeout(timer);
      void worker.terminate();
      if(!result||result.error||result.kind!==kind)reject(Error("FILE_REJECTED"));
      else resolveResult(result);
    };
    const timer=setTimeout(()=>finish(),12000);
    worker.once("message",finish);
    worker.once("error",()=>finish());
    worker.once("exit",()=>finish());
  });
}
