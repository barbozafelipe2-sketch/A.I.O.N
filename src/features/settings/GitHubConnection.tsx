import {useEffect,useRef,useState} from "react";

type Status={configured:boolean;account:{login:string}|null;installUrl:string|null};
type Repo={repo:string;branch:string;private:boolean};
type Repos={installationCount:number;repositories:Repo[];moreRepositories:boolean;moreInstallations:boolean};
const endpoint="/api/v1/integrations/github";
const labels:Record<string,string>={
  REAUTH_REQUIRED:"Confirme sua sessão Google e volte a Conectar GitHub.",
  GITHUB_RECONNECT:"O GitHub precisa de nova autorização. Reconecte a conta.",
  GITHUB_NOT_AUTHORIZED:"A conta ou o app não tem acesso a este repositório.",
};
async function api<T>(csrf:string,body?:unknown):Promise<T>{
  const res=await fetch(endpoint,{cache:"no-store",credentials:"same-origin",...(body?{
    method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrf},body:JSON.stringify(body)}:{})});
  const result=await res.json() as {data:T;error?:{code:string}};
  if(!res.ok)throw Error(result.error?.code??"UNAVAILABLE");
  return result.data;
}
export function GitHubConnection({csrfToken}:{csrfToken:string}){
  const [status,setStatus]=useState<Status>(),[notice,setNotice]=useState(""),[busy,setBusy]=useState(false);
  const [page,setPage]=useState<{installation:number;repo:number;data:Repos}>();
  const flight=useRef(false);
  useEffect(()=>{
    let active=true;
    void api<Status>(csrfToken).then(v=>{if(active)setStatus(v);},
      ()=>{if(active)setNotice("Não consegui conferir o acesso ao GitHub.");});
    return ()=>{active=false;};
  },[csrfToken]);
  async function run(work:()=>Promise<void>){
    if(flight.current)return;
    flight.current=true;setBusy(true);setNotice("");
    try{await work();}
    catch(e){setNotice(labels[e instanceof Error?e.message:""]??"Não consegui completar a solicitação ao GitHub.");}
    finally{flight.current=false;setBusy(false);}
  }
  async function browse(installation:number,repo:number){
    setPage({installation,repo,data:await api<Repos>(csrfToken,{action:"repos",installationPage:installation,repoPage:repo})});
  }
  return <section aria-label="GitHub" className="grid gap-2 rounded-xl border border-slate-600 p-3">
    <h3 className="font-semibold">GitHub</h3>
    <p className="text-sm text-slate-300">Conecte a conta para leitura dos repositórios autorizados. Isso não muda o login do A.I.O.N.</p>
    {status&&!status.configured&&<p role="status" className="text-sm">O GitHub App do A.I.O.N. ainda não está configurado neste ambiente.</p>}
    {status?.account&&<p>Conectado como <strong>{status.account.login}</strong>.</p>}
    {status?.configured&&<div className="flex flex-wrap gap-3">
      <button disabled={busy} type="button" className="text-sky-300 underline" onClick={()=>void run(async()=>{
        const {url}=await api<{url:string}>(csrfToken,{action:"connect"});
        const destination=new URL(url);
        if(destination.origin!=="https://github.com"||destination.pathname!=="/login/oauth/authorize")throw Error("UNAVAILABLE");
        window.location.assign(destination.href);
      })}>{status.account?"Reconectar GitHub":"Conectar GitHub"}</button>
      {status.account&&<>
        <button disabled={busy} type="button" className="text-sky-300 underline" onClick={()=>void run(()=>browse(1,1))}>Ver repositórios autorizados</button>
        <button disabled={busy} type="button" className="text-slate-300 underline" onClick={()=>void run(async()=>{
          await api(csrfToken,{action:"disconnect"});
          setPage(undefined);setStatus(await api<Status>(csrfToken));setNotice("Acesso removido do A.I.O.N.");
        })}>Desconectar deste app</button>
      </>}
    </div>}
    {status?.installUrl&&page?.data.installationCount===0&&
      <a className="text-sky-300 underline" href={status.installUrl} target="_blank" rel="noreferrer">Autorizar repositórios no GitHub</a>}
    {page&&<>
      {page.data.repositories.length===0&&<p>Nenhum repositório autorizado nesta página.</p>}
      <ul className="grid gap-1 text-sm">{page.data.repositories.map(repo=><li key={repo.repo} className="break-all">{repo.repo} · {repo.private?"Privado":"Público"} · {repo.branch}</li>)}</ul>
      <div className="flex flex-wrap gap-3">
        {page.repo>1&&<button disabled={busy} type="button" onClick={()=>void run(()=>browse(page.installation,page.repo-1))}>Página anterior</button>}
        {page.data.moreRepositories&&<button disabled={busy} type="button" onClick={()=>void run(()=>browse(page.installation,page.repo+1))}>Mais repositórios</button>}
        {page.installation>1&&<button disabled={busy} type="button" onClick={()=>void run(()=>browse(page.installation-1,1))}>Instalação anterior</button>}
        {page.data.moreInstallations&&<button disabled={busy} type="button" onClick={()=>void run(()=>browse(page.installation+1,1))}>Próxima instalação</button>}
      </div>
    </>}
    {notice&&<div role="status">{notice} {notice===labels.REAUTH_REQUIRED&&<a className="underline" href="/api/auth/google/start?return=%2F%3Fgithub%3Dsettings">Confirmar sessão Google</a>}</div>}
  </section>;
}
