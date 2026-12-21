import {z} from "zod";

const request=/^(?:(?:(?:pode |consegue )?(?:audita(?:r)?|analis[ae](?:r)?|l[êe]r?)|read|audit|review)(?:\s+(?:o|este|esse|esse meu|this))?(?:\s+(?:reposit[oó]rio|repo|repository))?\s*[:-]?\s+)?(https:\/\/github\.com\/[a-z0-9_-]{1,100}\/[a-z0-9_.-]{1,100}\/?)(?:\s*[?!])?$/i;
export function publicRepositoryFromMessage(text:string):string|null{
  const match=request.exec(text.trim());
  if(!match)return null;
  const url=new URL(match[1]!);
  const [owner,name]=url.pathname.split("/").filter(Boolean);
  const repository=name?.replace(/\.git$/i,"")??"";
  if(!owner||!repository||repository==="."||repository==="..")return null;
  return owner+"/"+repository;
}

/** A URL binds the exact file and reference rather than authorizing arbitrary
 * traversal of a repository. Only unambiguous refs (main or full SHA) qualify. */
export const githubFileTarget=z.object({
  ref:z.string().regex(/^(?:main|[a-f0-9]{40})$/i),
  path:z.string().min(1).max(500).refine(value=>value.split("/").every(segment=>
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(segment)&&segment!==".."&&segment!==".")),
  firstLine:z.number().int().min(1).max(32768).optional(),
  lastLine:z.number().int().min(1).max(32768).optional(),
}).strict().refine(v=>v.lastLine===undefined||(v.firstLine!==undefined&&v.lastLine>=v.firstLine));
export type GitHubFileTarget=z.infer<typeof githubFileTarget>;

function githubFileFromUrl(literal:string):{repo:string;file:GitHubFileTarget}|null{
  const match=/^https:\/\/github\.com\/([A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_.-]{1,100})\/blob\/(main|[a-f0-9]{40})\/([^?#]+)(?:#L(\d+)(?:-L(\d+))?)?$/i.exec(literal);
  if(!match||match[1]!.endsWith("/.")||match[1]!.endsWith("/.."))return null;
  const parsed=githubFileTarget.safeParse({ref:match[2]!.toLowerCase(),path:match[3],
    ...(match[4]?{firstLine:Number(match[4]),lastLine:Number(match[5]??match[4])}:{})});
  return parsed.success?{repo:match[1]!,file:parsed.data}:null;
}

/** Discover one source without guessing intent. Never substitute a repository
 * snapshot for an explicitly linked PR, branch, or file. */
export function chatRepositoryRead(text:string):{repo:string;dispatchMode:"BEFORE_BRAIN"|"ON_REQUEST";file?:GitHubFileTarget}|null{
  const explicit=publicRepositoryFromMessage(text);
  if(explicit)return {repo:explicit,dispatchMode:"BEFORE_BRAIN"};
  if(text.includes(String.fromCharCode(96))||text.split(/\r?\n/).some(line=>line.trimStart().startsWith(">")))return null;
  const urls=text.match(/https?:\/\/[^\s<>"']+/gi)??[];
  if(urls.length!==1)return null;
  const literal=urls[0]!.replace(/\)[?!.,;]*$/,"").replace(/[.,;!]+$/,"");
  const target=githubFileFromUrl(literal);
  if(target)return {...target,dispatchMode:"ON_REQUEST"};
  if (/[?#]/.test(literal)) return null;
  const repo=publicRepositoryFromMessage(literal);
  return repo?{repo,dispatchMode:"ON_REQUEST"}:null;
}

export function isChatGitHubSnapshot(action:string|undefined){
  return action==="github.publicSnapshot"||action==="github.repositorySnapshot";
}
