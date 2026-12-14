const maxBytes=4096;
export async function readProjectJson(req:Request,limit=maxBytes):Promise<unknown>{
  if(!req.body||req.headers.get("content-type")?.split(";")[0]!=="application/json")throw Error("INVALID_BODY");
  const reader=req.body.getReader();
  const parts:Uint8Array[]=[];let total=0;
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      total+=value.byteLength;
      if(total>limit){void reader.cancel().catch(()=>undefined);throw Error("BODY_LIMIT");}
      parts.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(parts))) as unknown;
  }finally{reader.releaseLock();}
}
