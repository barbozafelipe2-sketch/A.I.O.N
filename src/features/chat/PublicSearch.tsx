import {Workspace} from "./Workspace.js";
import {useState} from "react";

type Proposal={id:string;query:string;expires:number;signature:string;maxMicros:number;model:string};
type Row={id:string;created:string;amount:string|null;status:string};
type Evidence={searchedAt:string;sources:{url:string;title:string}[];synthesis?:{status:"CITED";text:string;sources:{url:string;title:string}[];claims?:{text:string;urls:string[];proof?:{url:string}}[]}};
const endpoint="/api/v1/public-search";
const usd=(n:number)=>new Intl.NumberFormat("pt-BR",{style:"currency",currency:"USD",maximumFractionDigits:6}).format(n/1000000);
const messages:Record<string,string>={
  REAUTH_REQUIRED:"Entre novamente para autorizar o gasto.",
  CONSENT_INVALID:"A confirmação expirou ou mudou. Solicite outra cotação.",
  PLAN_BLOCKED:"Consulta ou valor máximo fora do limite.",
  INSUFFICIENT_BUDGET:"Saldo insuficiente. Nenhuma busca enviada.",
  SEARCH_NOT_AUTHORIZED:"O executor está indisponível. Confira o histórico.",
  INVALID_ARTIFACT:"O formato não comporta este conteúdo. Tente Word ou JSON.",
  SEARCH_DISABLED:"Busca desativada.",
};
const states:Record<string,string>={COMPLETED:"Fontes disponíveis",FAILED:"Sem fontes utilizáveis",
  RUNNING:"Em andamento",BLOCKED:"Bloqueada",RECONCILING:"Custo ou resultado pendente de conciliação"};

export function PublicSearch({csrfToken,files,historyOnly=false}:{csrfToken:string;files:boolean;historyOnly?:boolean}){
  const [query,setQuery]=useState(""),[proposal,setProposal]=useState<Proposal>();
  const [rows,setRows]=useState<Row[]>([]),[busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  const [result,setResult]=useState<{id:string;value:Evidence}>(),[file,setFile]=useState<string>();
  async function api<T>(path:string,body?:unknown):Promise<T>{
    const response=await fetch(path,{cache:"no-store",credentials:"same-origin",...(body===undefined?{}:{
      method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify(body)})});
    const payload=await response.json() as {data:T;error?:{code:string}};
    if(!response.ok)throw Error(payload.error?.code??"CHECK_HISTORY");
    return payload.data;
  }
  async function run(action:()=>Promise<void>){
    setBusy(true);setNotice("");
    try{await action();}
    catch(error){setNotice(messages[error instanceof Error?error.message:""]??"Confira o histórico antes de repetir a operação.");}
    finally{setBusy(false);}
  }
  async function refresh(){setRows(await api<Row[]>(endpoint));}
  async function show(id:string){
    setFile(undefined);setResult(undefined);
    setResult({id,value:await api<Evidence>(endpoint+"?id="+id)});
  }
  async function confirm(p:Proposal){
    setProposal(undefined);setResult(undefined);setFile(undefined);
    const {id}=await api<{id:string}>(endpoint,{action:"confirm",id:p.id,query:p.query,
      signature:p.signature,expires:p.expires,approve:true});
    const list=await api<Row[]>(endpoint);
    setRows(list);
    if(list.some(r=>r.id===id&&r.status==="COMPLETED"))await show(id);
    else setNotice("Consulte o estado da pesquisa abaixo.");
  }
  async function save(kind:"docx"|"json"|"pdf"){
    if(!result)return;
    setFile(undefined);
    const {searchedAt,sources}=result.value;
    const value=kind==="json"?result.value:["Fontes da pesquisa",searchedAt,...sources.flatMap(s=>[s.title,s.url])];
    const entry=await api<{id:string}>("/api/v1/artifacts",{id:crypto.randomUUID(),taskRef:result.id,
      source:"generate",name:"Fontes."+kind,kind,value});
    setFile(entry.id);
  }
  return <details className="rounded-lg border border-slate-600 p-3" onToggle={e=>{
    if(e.currentTarget.open&&!busy)void run(refresh);
  }}>
    <summary className="cursor-pointer">{historyOnly?"Buscas anteriores":"Pesquisa pública"}</summary>
    <fieldset disabled={busy} className="mt-3 grid gap-3">
      {!historyOnly&&<><label>Enviar somente esta consulta ao provedor
        <textarea className="block w-full rounded bg-slate-900 p-2" value={query} maxLength={4096}
          onChange={e=>{setQuery(e.target.value);setProposal(undefined);}} placeholder="Não inclua dados privados"/>
      </label>
      <button type="button" disabled={!query.trim()} onClick={()=>void run(async()=>{
        setProposal(await api<Proposal>(endpoint,{action:"quote",query}));
      })}>Consultar preço máximo</button>
      {proposal&&<div className="grid gap-2 rounded bg-slate-800 p-3">
        <p className="break-words">{proposal.query}</p>
        <small>{proposal.model} · até {usd(proposal.maxMicros)} · válido até {new Date(proposal.expires).toLocaleTimeString()}</small>
        <button className="rounded bg-sky-600 p-2" type="button" onClick={()=>void run(()=>confirm(proposal))}>Autorizar uma busca</button>
        <button type="button" onClick={()=>setProposal(undefined)}>Cancelar</button>
      </div>}
      </>}
      <button type="button" onClick={()=>void run(refresh)}>Atualizar últimas pesquisas</button>
      {rows.map(row=><div key={row.id} className="text-sm">
        {new Date(row.created).toLocaleString()} · {states[row.status]??"Pendente"}
        {row.amount!==null&&" · estimativa "+usd(Number(row.amount))}
        {row.status==="RECONCILING"&&<button type="button" className="ml-2 text-sky-300" onClick={()=>void run(async()=>{
          const state=await api<{recovered:boolean}>(endpoint,{action:"recover",id:row.id});
          await refresh();
          setNotice(state.recovered?"Recibo recuperado.":"Ainda não há recibo confirmado. Não repita a busca.");
        })}>Recuperar recibo</button>}
        {row.status==="COMPLETED"&&<button type="button" className="ml-2 text-sky-300" onClick={()=>void run(()=>show(row.id))}>Abrir fontes</button>}
      </div>)}
      {result&&<div className="grid gap-2">
        {result.value.synthesis?.status==="CITED"&&<section className="rounded border border-slate-600 p-3">
          <h3 className="font-semibold">Síntese da pesquisa</h3>
          <p className="whitespace-pre-wrap break-words">{result.value.synthesis.text}</p>
          <small>Citações conferidas contra as fontes retornadas. Encontrar o mesmo trecho não comprova a afirmação.</small>
          {(result.value.synthesis.claims?.length??0)>0&&<ul className="mt-2 grid gap-2" aria-label="Evidências por afirmação">
            {result.value.synthesis.claims!.map((item,index)=><li key={index}>
              <p>{item.text}</p><small>{item.proof?"Trecho literal encontrado no excerto retornado.":item.urls.length?"Fonte vinculada; sem trecho literal confirmado.":"Sem fonte vinculada a este trecho."}</small>
              {item.urls.map((url,n)=><a key={url} href={url} target="_blank" rel="noopener noreferrer" className="ml-2 underline">Fonte {n+1}</a>)}
            </li>)}
          </ul>}
        </section>}
        {result.value.sources.map(s=><a key={s.url} className="break-words underline" href={s.url} target="_blank" rel="noopener noreferrer">{s.title} · {new URL(s.url).hostname}</a>)}
        {files&&<><button type="button" onClick={()=>void run(()=>save("docx"))}>Gerar Word das fontes</button>
          <button type="button" onClick={()=>void run(()=>save("pdf"))}>Gerar PDF das fontes</button>
          <button type="button" onClick={()=>void run(()=>save("json"))}>Gerar JSON das fontes</button></>}
        {file&&<a className="underline" href={"/api/v1/artifacts/"+encodeURIComponent(file)+"/download"}>Baixar arquivo privado</a>}
      </div>}
      <Workspace csrfToken={csrfToken} task={result?.id}/>
    </fieldset>
    <p role="status">{busy?"Processando…":notice}</p>
  </details>;
}
