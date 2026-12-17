/** URL shape validation shared by admission and transport; DNS authorization
 * is always performed independently in the server-side transport. */
export function publicPageTarget(value:string):URL|null{
  if(value.length>2_048||value.includes("\\")||[...value].some(char=>char.charCodeAt(0)<=32||char.charCodeAt(0)===127))return null;
  let parsed:URL;
  try{parsed=new URL(value);}catch{return null;}
  const hostname=parsed.hostname;
  if(parsed.protocol!=="https:"||parsed.port||parsed.username||parsed.password||value.includes("?")||value.includes("#")||
    !hostname.includes(".")||hostname.endsWith(".")||/^[\d.]+$/.test(hostname)||hostname.includes(":")||
    /(?:^|\.)(?:localhost|local|internal|test|invalid|example|home|onion)$/i.test(hostname))
    return null;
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
