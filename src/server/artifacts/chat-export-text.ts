import type { AuthPool } from "../auth/identity.js";
import { readChatSegments } from "../chat/segments.js";
import { CHAT_EXPORT_TEXT_LIMIT } from "./text-generation.js";

/** Read only the completed, pinned generation through its checked segments. */
export async function readChatExportText(pool:Pick<AuthPool,"query">,user:string,messageId:string,generationId:string,projectId:string|null){
  let text="",after=0;
  for(;;){
    const page=await readChatSegments(pool,{userId:user,messageId,generationId,after,limit:16,projectId});
    if(page.kind!=="PAGE"||page.status!=="COMPLETE"||page.after<=after)throw Error("INCOMPLETE");
    text+=page.segments.map(s=>s.text).join("");
    if(text.length>CHAT_EXPORT_TEXT_LIMIT)throw Error("EXPORT_LIMIT");
    if(!page.hasMore)break;
    after=page.after;
  }
  return text;
}
