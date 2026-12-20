/** Exactly one document ID from an owner-typed, unquoted HTTPS link.
 * Never guess a range, file or scope, and never forward URL query tokens. */
export function googleDocumentFromMessage(text:string):string|null {
  if(text.includes(String.fromCharCode(96))||text.split(/\r?\n/).some(line=>line.trimStart().startsWith(">")))return null;
  const urls=text.match(/https?:\/\/[^\s<>"']+/gi)??[];
  if(urls.length!==1)return null;
  const raw=urls[0]!.replace(/\)[?!.,;]*$/,"").replace(/[.,;!]+$/,"");
  try {
    const url=new URL(raw);
    if(url.origin!=="https://docs.google.com"||url.username||url.password||url.hash)return null;
    if([...url.searchParams.keys()].some(key=>key!=="usp")||url.searchParams.getAll("usp").length>1)return null;
    return /^\/document\/d\/([A-Za-z0-9_-]{1,200})(?:\/(?:edit|view))?\/?$/.exec(url.pathname)?.[1]??null;
  } catch {return null;}
}
