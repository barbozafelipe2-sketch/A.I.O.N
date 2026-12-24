// Offline Phase 5A contract. Transport, permission, spend and evidence persistence
// belong to the AION integration layer, not this pure projection.
export type PublicSource=Readonly<{url:string;title:string;publishedAt:string|null;discoveryOnly?:true}>;
type Failure="UNAVAILABLE"|"PERMISSION_DENIED"|"RATE_LIMIT"|"TIMEOUT";
export type SearchAttempt={status:"COMPLETED";searchedAt:string;sources:unknown[]}|
  {status:Failure};
export type PublicSearchEvidence=
  {status:"SOURCES_AVAILABLE";searchedAt:string;sources:PublicSource[]}|
  {status:Failure|"NO_USABLE_SOURCES";sources:[]};
function canonicalDate(value:unknown):string|null{
  if(typeof value!=="string"||value.length>35)return null;
  const t=new Date(value);
  return Number.isFinite(t.getTime())&&t.toISOString()===value?value:null;
}
function publicLink(input:unknown):string|null{
  if(typeof input!=="string"||input.length>2048)return null;
  try{
    const u=new URL(input);
    // Link-only projection; never use these URLs as fetch targets.
    if(u.protocol!=="https:"||u.username||u.password||u.port||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(u.hostname)||
      /(?:^|\.)(localhost|local|internal|test|invalid|onion)$/i.test(u.hostname)||
      /^\d+(?:\.\d+){3}$/.test(u.hostname))return null;
    // Never expose signed or credential-bearing URLs as public citations.
    for(const key of u.searchParams.keys()){
      const tag=key.toLowerCase().replace(/[^a-z0-9]/g,"");
      if(["token","key","apikey","auth","authorization","accesstoken","idtoken","signature","sig"].includes(tag)||
        tag.startsWith("xamz")||tag.startsWith("xgoog"))return null;
    }
    u.hash="";
    return u.href.length<=2048?u.href:null;
  }catch{return null;}
}
export function projectPublicSearch(attempt:unknown):PublicSearchEvidence{
  if(typeof attempt!=="object"||attempt===null)return {status:"UNAVAILABLE",sources:[]};
  const response=attempt as Record<string,unknown>;
  const status=response.status;
  if(status!=="COMPLETED")return {status:status==="PERMISSION_DENIED"||status==="RATE_LIMIT"||status==="TIMEOUT"?status:"UNAVAILABLE",sources:[]};
  const searchedAt=canonicalDate(response.searchedAt);
  if(!searchedAt||!Array.isArray(response.sources))return {status:"NO_USABLE_SOURCES",sources:[]};
  const seen=new Set<string>(),sources:PublicSource[]=[];
  for(const raw of response.sources.slice(0,32)){
    if(typeof raw!=="object"||raw===null)continue;
    const row=raw as Record<string,unknown>,url=publicLink(row.url);
    if(!url||seen.has(url))continue;
    const title=typeof row.title==="string"?row.title.trim().slice(0,160):"";
    if(!title)continue;
    seen.add(url);
    const date=canonicalDate(row.publishedAt);
    sources.push({url,title,publishedAt:date&&date<=searchedAt?date:null,...(row.discoveryOnly===true?{discoveryOnly:true as const}:{})});
    if(sources.length===8)break;
  }
  return sources.length?{status:"SOURCES_AVAILABLE",searchedAt,sources}:{status:"NO_USABLE_SOURCES",sources:[]};
}
