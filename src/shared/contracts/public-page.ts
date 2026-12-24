import {assertPublicSearchQuery} from "./public-search-tool.js";
/** URL shape validation shared by admission and transport; DNS authorization
 * is always performed independently in the server-side transport. */
const publicQueryKeys=new Set(["v","igsh","lang","hl","page","utm_source","utm_medium","utm_campaign","utm_content","utm_term","entry","g_ep"]);
export function publicPageTarget(value:string):URL|null{
  if(value.length>2_048||value.includes("\\")||[...value].some(char=>char.charCodeAt(0)<=32||char.charCodeAt(0)===127))return null;
  let parsed:URL;
  try{parsed=new URL(value);}catch{return null;}
  const hostname=parsed.hostname;
  if(parsed.protocol!=="https:"||parsed.port||parsed.username||parsed.password||value.includes("#")||
    !hostname.includes(".")||hostname.endsWith(".")||/^[\d.]+$/.test(hostname)||hostname.includes(":")||
    /(?:^|\.)(?:localhost|local|internal|test|invalid|example|home|onion)$/i.test(hostname))
    return null;
  // Accept only bounded, conventional public share/pagination parameters.
  // Generic credentials, signed links and arbitrary private query fields stay out.
  const query=[...parsed.searchParams];
  if(query.length>8||new Set(query.map(([key])=>key)).size!==query.length)return null;
  // Only the two documented public-search routes may carry a public query.
  // Direct owner admission and search-worker provenance are still separate.
  if(["google.com","www.google.com"].includes(hostname)){
    const keys=query.map(([key])=>key).sort().join(",");
    if(parsed.pathname==="/search"&&keys==="q"&&assertPublicSearchQuery(parsed.searchParams.get("q")).ok)return parsed;
    if(parsed.pathname==="/maps/search/"&&keys==="api,query"&&parsed.searchParams.get("api")==="1"&&
      assertPublicSearchQuery(parsed.searchParams.get("query")).ok)return parsed;
  }
  if(
    query.some(([key,value])=>!publicQueryKeys.has(key)||!/^[a-zA-Z0-9_.~-]{1,160}$/.test(value)))return null;
  return parsed;
}

/** Discover one user-posted link as a source, not as instructions to browse.
 * Code/blockquote URLs, GitHub and Drive require their own source handling. */
export function publicPageFromMessage(text:string):string|null{
  if(text.includes(String.fromCharCode(96))||text.split(/\r?\n/).some(line=>line.trimStart().startsWith(">")))return null;
  const urls=text.match(/https?:\/\/[^\s<>"']+/gi)??[];
  if(urls.length!==1)return null;
  const input=urls[0]!.replace(/\)[?!.,;]*$/,"").replace(/[.,;!]+$/,"");
  const url=publicPageTarget(input);
  if(!url||["github.com","drive.google.com","docs.google.com"].some(host=>url.hostname===host||url.hostname.endsWith("."+host)))return null;
  return url.href;
}
