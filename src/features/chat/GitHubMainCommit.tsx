import {useRef,useState} from "react";
import {mainCommitChatPath,type MainCommitProposal} from "../../shared/contracts/github-main-chat.js";

type Review={operation:string;files:Array<{path:string;before:string;after:string}>};
type Result={state:"REVIEW"|"COMMITTED"|"UNCERTAIN";sha?:string};
const reasons:Record<string,string>={
  GITHUB_NOT_CONFIGURED:"O conector GitHub do AION ainda não foi configurado. O Runner não é necessário para commits diretos.",
  GITHUB_CONTENTS_WRITE_REQUIRED:"O GitHub App precisa de Contents: Read and write neste repositório.",
  LINK_MISSING:"Reconecte o GitHub nas Configurações.",
  GITHUB_REVIEW_NOT_FOUND:"O recibo não está disponível nesta sessão. Confira a main no GitHub antes de pedir outro commit.",
  GITHUB_RECONNECT:"Reconecte o GitHub nas Configurações.",
  GITHUB_MAIN_MOVED:"A main mudou. Peça uma nova proposta baseada no commit atual.",
  GITHUB_REVIEW_MISMATCH:"A revisão expirou ou os arquivos mudaram. Abra uma nova revisão.",
  GITHUB_FILE_BLOCKED:"A proposta precisa alterar arquivos de texto existentes, não executáveis.",
  REAUTH_REQUIRED:"Confirme sua sessão antes de aprovar novamente.",
};

function savedDispatch(key: string): string | null {
  try {
    const id = sessionStorage.getItem(key);
    return id && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ? id : null;
  } catch { return null; }
}

export function GitHubMainCommit({proposal,csrfToken,messageKey}:{proposal:MainCommitProposal;csrfToken:string;messageKey:string}){
  const key="aion.github-dispatch:"+messageKey;
  const [dispatched,setDispatched]=useState(()=>savedDispatch(key));
  const [review,setReview]=useState<Review|null>(null);
  const [result,setResult]=useState<Result|null>(()=>dispatched?{state:"UNCERTAIN"}:null);
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const requestInFlight=useRef(false);
  async function send<T>(input:unknown):Promise<T>{
    const res=await fetch(mainCommitChatPath,{method:"POST",credentials:"same-origin",cache:"no-store",
      headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify(input),signal:AbortSignal.timeout(45000)});
    const body=await res.json() as {data?:T;error?:{code?:string}};
    if(!res.ok||!body.data)throw Error(body.error?.code??"GITHUB_WRITE_UNAVAILABLE");
    return body.data;
  }
  async function act(action:"review"|"commit"|"status"){
    if(requestInFlight.current)return;
    requestInFlight.current=true;setBusy(true);setError("");
    try{
      if(action==="review"){
        setReview(await send<Review>({action,proposal}));
      }else if(action==="commit"&&review&&!dispatched){
        // Persist only the opaque operation ID before sending; a reload must not resend.
        try { sessionStorage.setItem(key,review.operation); } catch { /* server approval remains single-use */ }
        setDispatched(review.operation);
        setResult({state:"UNCERTAIN"});
        setResult(await send<Result>({action,proposal,operation:review.operation}));
      }else if(action==="status"&&dispatched){
        const checked=await send<Result>({action,proposal,operation:dispatched});
        // REVIEW alone does not rule out an original HTTP request still arriving.
        setResult(checked.state==="REVIEW"?{state:"UNCERTAIN"}:checked);
      }
    }catch(e){
      const code=e instanceof Error?e.message:"";
      // This response is definitive: the server refused before claiming approval.
      if(action==="commit"&&["REAUTH_REQUIRED","LINK_MISSING","GITHUB_CONTENTS_WRITE_REQUIRED"].includes(code)){
        try { sessionStorage.removeItem(key); } catch { /* storage may be unavailable */ }
        setDispatched(null);setResult(null);
      }
      setError(reasons[code]??(action==="review"?"Não consegui abrir a revisão no GitHub.":"Não consegui confirmar o resultado. Confira o estado sem reenviar."));
    }finally{setBusy(false);requestInFlight.current=false;}
  }
  const commitUrl=result?.state==="COMMITTED"&&result.sha&&/^[a-f0-9]{40}$/.test(result.sha)?
    "https://github.com/"+proposal.repository+"/commit/"+result.sha:null;
  return <section aria-label="Commit no GitHub" className="my-3 min-w-0 rounded-xl border border-slate-600 p-3">
    <strong>{proposal.repository} · main</strong>
    {!review&&!dispatched&&<button type="button" disabled={busy} className="chat-inline-action" onClick={()=>void act("review")}>Revisar proposta de commit</button>}
    {review&&<>
      <p>{proposal.message}</p><small>Base: {proposal.expectedHead.slice(0,12)}</small>
      {review.files.map(file=><details key={file.path} open className="my-2 min-w-0"><summary>{file.path}</summary>
        <p>Antes</p><pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words">{file.before}</pre>
        <p>Depois</p><pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words">{file.after}</pre>
      </details>)}
      {!dispatched&&(!result||result.state==="REVIEW")&&<>
        <p>O commit vai direto para a main e pode acionar as automações do repositório.</p>
        <button type="button" disabled={busy} className="chat-inline-action" onClick={()=>void act("commit")}>Aprovar e gravar na main</button>
      </>}
    </>}
    {result?.state==="UNCERTAIN"&&<>
      <p role="status">O GitHub ainda não confirmou o resultado para o AION.</p>
      <button type="button" disabled={busy} className="chat-inline-action" onClick={()=>void act("status")}>Conferir resultado sem reenviar</button>
    </>}
    {commitUrl&&<a className="chat-inline-action" href={commitUrl} target="_blank" rel="noreferrer">Ver commit gravado na main</a>}
    {error&&<p role="status">{error}</p>}
  </section>;
}
