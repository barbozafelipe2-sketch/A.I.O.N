import {z} from "zod";

export const mainCommitChatPath="/api/v1/integrations/github/main-commit";
const path=z.string().min(1).max(160).refine(p=>p.split("/").every(part=>
  /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part)&&!/credentials|secrets?/i.test(part))&&
  /\.(?:md|txt|m?[jt]sx?|css|html|json|py|rs|go|java|rb|swift)$/i.test(p)&&
  !/(?:^|\/)(?:node_modules|dist|vendor)(?:\/|$)|(?:^|\/)(?:package-lock|composer\.lock|yarn\.lock)\b/i.test(p));
export const mainCommitProposal=z.object({
  repository:z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/),
  expectedHead:z.string().regex(/^[a-f0-9]{40}$/),
  message:z.string().trim().min(1).max(120).refine(s=>!["\r","\n","\0"].some(c=>s.includes(c))),
  edits:z.array(z.object({path,text:z.string().max(12000).refine(s=>!s.includes("\0"))}).strict()).min(1).max(4),
}).strict().refine(v=>new Set(v.edits.map(e=>e.path.toLowerCase())).size===v.edits.length);
export type MainCommitProposal=z.infer<typeof mainCommitProposal>;

export function parseMainCommitProposal(text:string|null|undefined):MainCommitProposal|null{
  if(!text||text.length>65000)return null;
  const matches=[...text.matchAll(/(?:^|\n)\x60{3}aion-commit[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}(?=\r?\n|$)/g)];
  if(matches.length!==1)return null;
  try{const r=mainCommitProposal.safeParse(JSON.parse(matches[0]![1]!));return r.success?r.data:null;}catch{return null;}
}
