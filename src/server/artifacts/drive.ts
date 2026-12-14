import type { AuthPool } from "../auth/identity.js";
import { readPrivate } from "./delivery.js";
import { digest,job,runBound,type Gate } from "./capabilities.js";

interface TestDrive extends Gate {
  testFolder:string;
  putOnce(operation:string,folder:string,name:string,bytes:Uint8Array,signal:AbortSignal):Promise<string>;
  readBack(folder:string,id:string,signal:AbortSignal):Promise<Uint8Array>;
}
export async function deliverTestPdf(pool:AuthPool,owner:string,input:unknown,drive:TestDrive|null,signal:AbortSignal){
  const req=job.parse(input);
  if(req.kind!=="drive"||req.owner!==owner||!drive||req.folder!==drive.testFolder)throw Error("DRIVE_DISABLED");
  const file=await readPrivate(pool,owner,req.artifactId);
  if(!file||file.entry.kind!=="pdf"||file.entry.sha256!==req.sha256)throw Error("PDF_REQUIRED");
  return runBound(drive,req,signal,async stop=>{
    const id=await drive.putOnce(req.operation,req.folder,file.entry.name,file.bytes,stop);
    if(!/^[\w-]{1,200}$/.test(id))throw Error("DRIVE_REF");
    const copy=await drive.readBack(req.folder,id,stop);
    if(digest(copy)!==req.sha256)throw Error("DRIVE_INTEGRITY");
    const value={id,sha256:req.sha256};
    return {value,receiptHash:digest(JSON.stringify(value))};
  });
}

/** General delivery port: the test-PDF path above, opened to any READY
 * artifact and any configured folder. putOnce must be idempotent per
 * operation — a retry after an uncertain outcome returns the existing
 * file instead of creating a duplicate. */
export interface DrivePort extends Gate {
  folder:string;
  putOnce(operation:string,folder:string,name:string,mime:string,bytes:Uint8Array,signal:AbortSignal):Promise<string>;
  readBack(folder:string,id:string,signal:AbortSignal):Promise<Uint8Array>;
}

export async function deliverArtifact(pool:AuthPool,owner:string,input:unknown,drive:DrivePort|null,signal:AbortSignal){
  const req=job.parse(input);
  if(req.kind!=="drive"||req.owner!==owner||!drive||req.folder!==drive.folder)throw Error("DRIVE_DISABLED");
  const file=await readPrivate(pool,owner,req.artifactId);
  if(!file||file.entry.sha256!==req.sha256)throw Error("ARTIFACT_REQUIRED");
  return runBound(drive,req,signal,async stop=>{
    const id=await drive.putOnce(req.operation,req.folder,file.entry.name,file.entry.mime,file.bytes,stop);
    if(!/^[\w-]{1,200}$/.test(id))throw Error("DRIVE_REF");
    const copy=await drive.readBack(req.folder,id,stop);
    if(digest(copy)!==req.sha256)throw Error("DRIVE_INTEGRITY");
    const value={id,sha256:req.sha256,kind:file.entry.kind};
    return {value,receiptHash:digest(JSON.stringify(value))};
  });
}
