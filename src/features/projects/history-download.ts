import {z} from "zod";

const uuid=z.string().uuid();
const bodyKind=z.enum(["INLINE","PRIVATE_TEXT","SEGMENTS"]);
const meta=z.object({data:z.object({projectId:uuid,item:z.object({id:uuid,version:z.number().int().positive(),bodyKind,generationId:uuid.nullable()})})});
const answer=z.object({data:z.object({text:z.string().nullable(),generationId:uuid.nullable(),status:z.enum(["RECEIVED","COMPLETE"])})});
const segmentPage=z.object({data:z.object({kind:z.literal("PAGE"),generationId:uuid,status:z.literal("COMPLETE"),after:z.number().int().positive(),
  hasMore:z.boolean(),segments:z.array(z.object({segmentNo:z.number().int().positive(),text:z.string().min(1),bytes:z.number().int().positive()})).min(1).max(16)})});
export type HistoryReference=z.infer<typeof meta>["data"]["item"];
const ceiling=16*1024*1024;
const digestEncoder=new TextEncoder();

async function get(path:string,request:typeof fetch,signal:AbortSignal){
  const response=await request(path,{method:"GET",credentials:"same-origin",cache:"no-store",signal,redirect:"error"});
  if(!response.ok)throw Error(response.status===404||response.status===403||response.status===401?"HISTORY_SCOPE_LOST":"HISTORY_CONTENT_UNAVAILABLE");
  return response;
}
async function verifiedMetadata(projectId:string,item:HistoryReference,request:typeof fetch,signal:AbortSignal){
  const result=meta.parse(await (await get("/api/v1/projects/"+projectId+"/chat/history?message="+item.id,request,signal)).json()).data;
  if(result.projectId!==projectId||result.item.id!==item.id||result.item.version!==item.version||
    result.item.generationId!==item.generationId||result.item.bodyKind!==item.bodyKind)throw Error("HISTORY_REFERENCE_CHANGED");
}

async function fileText(response:Response){
  if(!response.body)throw Error("HISTORY_CONTENT_UNAVAILABLE");
  const reader=response.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
  const parts:string[]=[];let bytes=0;
  try{
    for(;;){
      const result=await reader.read();
      if(result.done)break;
      bytes+=result.value.byteLength;
      if(bytes>ceiling)throw Error("HISTORY_EXPORT_LIMIT");
      parts.push(decoder.decode(result.value,{stream:true}));
    }
    return parts.join("")+decoder.decode();
  }finally{await reader.cancel().catch(()=>undefined);reader.releaseLock();}
}

/** Local export of one completed project message; no URLs from its body and
 * no remote writes. The server owns permission/integrity checks on each page. */
export async function readProjectHistoryText(projectIdRaw:string,itemRaw:HistoryReference,signal:AbortSignal,request=fetch){
  const projectId=uuid.parse(projectIdRaw),item=meta.shape.data.shape.item.parse(itemRaw);
  const path="/api/v1/chat/messages/"+item.id;
  const scope="projectId="+projectId;
  await verifiedMetadata(projectId,item,request,signal);
  let text:string;
  if(item.bodyKind==="SEGMENTS"){
    if(!item.generationId)throw Error("HISTORY_REFERENCE_CHANGED");
    const segments:string[]=[];let after=0,bytes=0;
    for(;;){
      const res=await get(path+"/segments?"+scope+"&generationId="+item.generationId+"&after="+after+"&limit=16",request,signal);
      const page=segmentPage.parse(await res.json()).data;
      if(page.generationId!==item.generationId)throw Error("HISTORY_REFERENCE_CHANGED");
      for(const part of page.segments){
        if(part.segmentNo!==++after||digestEncoder.encode(part.text).byteLength!==part.bytes)throw Error("HISTORY_SEGMENT_GAP");
        bytes+=part.bytes;if(bytes>ceiling)throw Error("HISTORY_EXPORT_LIMIT");
        segments.push(part.text);
      }
      if(page.after!==after)throw Error("HISTORY_SEGMENT_GAP");
      if(!page.hasMore)break;
    }
    text=segments.join("");
  }else{
    const res=await get(path+"/content?"+scope+(item.bodyKind==="PRIVATE_TEXT"?"&download=1":""),request,signal);
    if(res.headers.get("content-type")?.startsWith("text/plain")&&item.bodyKind==="PRIVATE_TEXT")text=await fileText(res);
    else{
      const body=answer.parse(await res.json()).data;
      if(body.text===null||body.generationId!==null)throw Error("HISTORY_CONTENT_UNAVAILABLE");
      text=body.text;if(digestEncoder.encode(text).byteLength>ceiling)throw Error("HISTORY_EXPORT_LIMIT");
    }
  }
  if(!text)throw Error("HISTORY_CONTENT_UNAVAILABLE");
  await verifiedMetadata(projectId,item,request,signal);
  if(signal.aborted)throw Error("HISTORY_SCOPE_LOST");
  return text;
}

/** Export one bounded, explicitly selected slice of loaded project history.
 * Browser-local, no partial file, and revalidate every message before delivery. */
export async function exportLoadedProjectHistory(projectRaw:string,items:readonly {
  item: HistoryReference; seq:number; role:"USER"|"ASSISTANT";
}[],signal:AbortSignal,request=fetch){
  const project=uuid.parse(projectRaw);
  if(!items.length||items.length>25)throw Error("HISTORY_EXPORT_LIMIT");
  const refs=items.map(row=>({item:meta.shape.data.shape.item.parse(row.item),
    seq:z.number().int().positive().parse(row.seq),role:z.enum(["USER","ASSISTANT"]).parse(row.role)})).sort((a,b)=>a.seq-b.seq);
  if(new Set(refs.map(row=>row.seq)).size!==refs.length||new Set(refs.map(row=>row.item.id)).size!==refs.length)
    throw Error("HISTORY_REFERENCE_CHANGED");
  let bytes=0;const parts:string[]=[];
  for(const row of refs){
    const text=await readProjectHistoryText(project,row.item,signal,request);
    const part="["+row.seq+"] "+(row.role==="USER"?"Você":"A.I.O.N.")+"\n"+text+"\n\n";
    bytes+=digestEncoder.encode(part).byteLength;
    if(bytes>ceiling)throw Error("HISTORY_EXPORT_LIMIT");
    parts.push(part);
  }
  for(const row of refs)await verifiedMetadata(project,row.item,request,signal);
  if(signal.aborted)throw Error("HISTORY_SCOPE_LOST");
  return parts.join("");
}
