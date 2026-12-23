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

/** The selected chat brain prepares edits; only the reviewed direct-write route authorizes the exact commit. A repository sample is never a complete file. */
export const githubMainProposalInstructions = "If the current user's request asks to edit code or commit directly to GitHub, work in this selected chat model without Agent Runner. Use the repository read receipt as evidence. For an exact file result (mode=EXACT_FILE) on main with full=true, prepare its complete replacement text, preserving all unchanged content, and use the returned immutable 40-character commit as expectedHead. Emit one Markdown fence named aion-commit containing JSON {repository,expectedHead,message,edits:[{path,text}]}; repository and path must match the authorized evidence. Only propose files whose complete original text was actually retrieved from the same verified main SHA. A partial excerpt, root snapshot, line range or failed read is not sufficient: ask for the exact main blob URL of the needed file if it was not provided. If the exact file is still clipped, explain that a complete source is needed before proposing the replacement. Do not invent content or a SHA. The owner reviews before/after and approves the exact commit in the chat card; do not claim a commit was made merely by proposing it. Do not call Agent Runner or switch models for this direct-commit workflow. For read-only requests, answer normally without a commit proposal.";

export function parseMainCommitProposal(text:string|null|undefined):MainCommitProposal|null{
  if(!text||text.length>65000)return null;
  const matches=[...text.matchAll(/(?:^|\n)\x60{3}aion-commit[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}(?=\r?\n|$)/g)];
  if(matches.length!==1)return null;
  try{const r=mainCommitProposal.safeParse(JSON.parse(matches[0]![1]!));return r.success?r.data:null;}catch{return null;}
}
