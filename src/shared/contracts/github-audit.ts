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

/** Discover one source without guessing intent. Never substitute a repository
 * snapshot for an explicitly linked PR, branch, or file. */
export function chatRepositoryRead(text:string):{repo:string;dispatchMode:"BEFORE_BRAIN"|"ON_REQUEST"}|null{
  const explicit=publicRepositoryFromMessage(text);
  if(explicit)return {repo:explicit,dispatchMode:"BEFORE_BRAIN"};
  if(text.includes(String.fromCharCode(96))||text.split(/\r?\n/).some(line=>line.trimStart().startsWith(">")))return null;
  const urls=text.match(/https?:\/\/[^\s<>"']+/gi)??[];
  if(urls.length!==1)return null;
  const literal=urls[0]!.replace(/\)[?!.,;]*$/,"").replace(/[.,;!]+$/,"");
  if (/[?#]/.test(literal)) return null;
  const repo=publicRepositoryFromMessage(literal);
  return repo?{repo,dispatchMode:"ON_REQUEST"}:null;
}

export function isChatGitHubSnapshot(action:string|undefined){
  return action==="github.publicSnapshot"||action==="github.repositorySnapshot";
}
