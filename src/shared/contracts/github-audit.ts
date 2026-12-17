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

export function isChatGitHubSnapshot(action:string|undefined){
  return action==="github.publicSnapshot"||action==="github.repositorySnapshot";
}
