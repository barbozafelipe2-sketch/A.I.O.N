export type WebEvidence={searchedAt:string;sources:{url:string;title:string}[];
  synthesis?:{status:"CITED";text:string;sources:{url:string;title:string}[]}};
export type WebTurn={id:string;query:string;createdAt:number;status:string;pending?:boolean;evidence?:WebEvidence};

export function ChatWebResult({turn,onRefresh}:{turn:WebTurn;onRefresh:()=>void}){
  return <li data-chat-message="1" className="grid gap-2 break-words">
    <p className="ml-auto max-w-[85%] rounded-2xl border border-sky-700/50 bg-sky-600/25 px-3 py-2"><strong className="sr-only">Você</strong>{turn.query}</p>
    <section aria-label="Resposta com pesquisa na web" className="max-w-[94%] rounded-2xl border border-slate-700 bg-slate-800/80 px-3 py-2">
      <p role="status" className="text-sm">{turn.status}</p>
      {turn.evidence&&<>
        {turn.evidence.synthesis?.status==="CITED"&&<p className="my-2 whitespace-pre-wrap">{turn.evidence.synthesis.text}</p>}
        <ul className="my-2 space-y-1" aria-label="Fontes da pesquisa">
          {turn.evidence.sources.map(source=><li key={source.url}><a className="text-sky-300 underline" href={source.url} target="_blank" rel="noopener noreferrer">{source.title}</a></li>)}
        </ul>
      </>}
      {turn.pending&&<button type="button" className="mt-2 text-sky-300 underline" onClick={onRefresh}>Conferir a mesma busca</button>}
    </section>
  </li>;
}
