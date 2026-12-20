export const maxChatReferenceBytes=12_000;
export const maxChatReferenceFiles=4;
const artifactId=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function canonicalChatAttachmentIds(input:unknown):string[]|null{
  if(!Array.isArray(input)||input.length>maxChatReferenceFiles)return null;
  const ids:string[]=[];
  for(const id of input){
    if(typeof id!=="string"||!artifactId.test(id))return null;
    const normalized=id.toLowerCase();
    if(ids.includes(normalized))return null;
    ids.push(normalized);
  }
  return ids;
}

/** A separate current instruction for read-only analysis of a stored document.
 * Bound by encoded bytes to leave room in every MAP/REDUCE/ANSWER context. */
export const maxStoredTextQuestionBytes=600;
export function validStoredTextQuestion(input:unknown):input is string {
  return typeof input==="string"&&!!input.trim()&&!input.includes("\0")&&
    new TextEncoder().encode(input).byteLength<=maxStoredTextQuestionBytes;
}
