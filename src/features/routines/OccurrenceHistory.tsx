import {useEffect,useRef,useState} from "react";
import {z} from "zod";
import type {Routine} from "./editor.js";
import {inspectManualRequest,readManualRequest,rememberManualRequest,type ManualRequest,type ManualRequestRead} from "./manual-request.js";

const page=z.object({
  items:z.array(z.object({id:z.string().uuid(),kind:z.string().nullable(),scheduledFor:z.string().datetime(),
    status:z.string(),scheduleVersion:z.number(),completedAt:z.string().datetime().nullable(),count:z.string().nullable()})),
  next:z.string().uuid().nullable()
});
const labels:Record<string,string>={QUEUED:"Na fila",RUNNING:"Em execução",COMPLETED:"Concluída",BLOCKED:"Bloqueada",
  SKIPPED_LATE:"Ignorada por atraso",SKIPPED_LIMIT:"Limite de recuperação atingido",CANCELLED:"Cancelada",FAILED:"Falhou"};
const kinds:Record<string,string>={MANUAL:"Manual",SCHEDULED:"Agendada",COALESCED:"Agrupada",CONDITION:"Condicional"};
const button="rounded-lg border border-slate-500 px-3 py-2 disabled:opacity-50";
const local=(value:string)=>new Date(value).toLocaleString("pt-BR",{timeZoneName:"short"});

export function OccurrenceHistory({routine,csrfToken,canRun,workerEnabled}:{
  routine:Routine;csrfToken:string;canRun:boolean;workerEnabled:boolean;
}){
  const [open,show]=useState(false),[loading,setLoading]=useState(false),[sending,setSending]=useState(false);
  const [notice,note]=useState(""),[failure,fail]=useState(false);
  const [history,setHistory]=useState<z.infer<typeof page>>();
  const request=useRef<ManualRequest|null>(null),read=useRef<AbortController|null>(null),inFlight=useRef(false);
  const [pending,setPending]=useState(false),[conflict,setConflict]=useState(false);
  const base="/api/v1/routines/"+routine.id;
  useEffect(()=>{
    try {request.current=readManualRequest(routine.id,window.sessionStorage);} catch {request.current=null;}
    setPending(Boolean(request.current));setConflict(false);
    return ()=>read.current?.abort();
  },[routine.id]);
  function saveRequest(value:ManualRequest|null){
    try {if(!rememberManualRequest(routine.id,value,window.sessionStorage))return false;} catch {return false;}
    request.current=value;setPending(Boolean(value));return true;
  }
  async function load(cursor?:string){
    read.current?.abort();
    const c=new AbortController();
    read.current=c;
    setLoading(true);fail(false);
    try{
      const res=await fetch(base+"/occurrences"+(cursor?"?before="+cursor:""),{credentials:"same-origin",cache:"no-store",signal:c.signal});
      if(!res.ok)throw Error();
      const next=page.parse((await res.json()).data);
      if(!c.signal.aborted)setHistory(prev=>cursor&&prev?{items:[...prev.items,...next.items],next:next.next}:next);
    }catch{if(!c.signal.aborted)fail(true);}
    finally{if(!c.signal.aborted)setLoading(false);}
  }
  async function enqueue(){
    if(inFlight.current || !workerEnabled || !canRun)return;
    let saved:ManualRequestRead;
    try {saved=inspectManualRequest(routine.id,window.sessionStorage);}catch{saved={status:"UNAVAILABLE"};}
    if(saved.status==="UNAVAILABLE"){
      note("Não foi possível consultar a tentativa anterior neste navegador. Nenhum pedido foi enviado.");return;
    }
    if(saved.status==="CORRUPT"){
      request.current=null;setPending(true);setConflict(true);
      note("O registro da tentativa anterior está incompleto. Confira o histórico antes de descartá-lo.");
      show(true);await load();return;
    }
    request.current=saved.status==="PENDING"?saved.request:null;
    if(!request.current){
      if(!window.confirm("Enfileirar uma contagem extra sem mudar a agenda? O processamento ocorrerá na próxima verificação disponível."))return;
      if(!saveRequest({clientRequestId:crypto.randomUUID(),expectedVersion:routine.version})){
        note("Este navegador não pôde guardar a tentativa. Nenhum pedido foi enviado.");return;
      }
    }
    const submitted=request.current!;
    inFlight.current=true;setSending(true);setConflict(false);note("");
    try{
      const res=await fetch(base+"/run-now",{method:"POST",credentials:"same-origin",
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify(submitted)});
      if(res.ok){
        const receipt=z.object({data:z.object({occurrenceId:z.string().uuid(),taskId:z.string().uuid()})}).safeParse(await res.json());
        if(!receipt.success){note("O servidor não confirmou o pedido. Confira o histórico antes de repetir.");return;}
        const current=readManualRequest(routine.id,window.sessionStorage);
        if(current?.clientRequestId===submitted.clientRequestId&&current.expectedVersion===submitted.expectedVersion){
          if(!saveRequest(null)){note("Pedido registrado. Confira o histórico antes de tentar de novo.");show(true);await load();return;}
        }
        note("Pedido manual registrado. Confira o estado no histórico.");
        show(true);await load();
      }else if(res.status===403)note("Entre novamente para confirmar a execução manual.");
      else if(res.status===409){
        setConflict(true);note("Não foi possível confirmar a tentativa anterior. Confira o histórico antes de descartá-la.");
        show(true);await load();
      }
      else note("Pedido sem confirmação. Confira o histórico antes de tentar de novo.");
    }catch{note("Conexão interrompida. Tente novamente para consultar o mesmo pedido.");}
    finally{inFlight.current=false;setSending(false);}
  }
  return <section aria-label={"Ocorrências de "+routine.name} className="space-y-2">
    <div className="flex flex-wrap gap-2">
      {canRun&&<button type="button" className={button} disabled={sending||!workerEnabled}
        onClick={()=>void enqueue()}>{sending?"Enviando…":pending?"Repetir pedido":"Enfileirar agora"}</button>}
      {pending&&conflict&&<button type="button" className={button} disabled={sending}
        onClick={()=>{if(window.confirm("Já conferiu o histórico? Descartar esta tentativa não cancela uma execução que já tenha sido registrada.")){
          if(saveRequest(null)){setConflict(false);note("Tentativa descartada neste navegador. Nenhum novo pedido foi enviado.");}
          else note("Não foi possível descartar a tentativa.");
        }}}>Descartar tentativa</button>}
      <button type="button" className={button} aria-expanded={open}
        onClick={()=>{if(!open)void load();show(!open);}}>{open?"Ocultar histórico":"Histórico"}</button>
    </div>
    {notice&&<p role="status">{notice}</p>}
    {open&&<div className="space-y-2 border-t border-slate-700 pt-2">
      <div className="flex flex-wrap items-center justify-between gap-1"><strong>Ocorrências</strong>
        <button className={button} type="button" disabled={loading} onClick={()=>void load()}>Atualizar histórico</button></div>
      {loading&&<p role="status">Consultando…</p>}
      {failure&&<p role="alert">Não foi possível atualizar o histórico.</p>}
      {history&&!history.items.length&&!failure&&<p>Nenhuma ocorrência registrada.</p>}
      <ol className="divide-y divide-slate-700">{history?.items.map(item=><li key={item.id} className="py-2">
        <p>{kinds[item.kind??""]??"Anterior"} · v{item.scheduleVersion} · {labels[item.status]??item.status}</p>
        <time className="text-slate-300" dateTime={item.scheduledFor}>{local(item.scheduledFor)}</time>
        {item.status==="COMPLETED"&&item.count!==null&&item.completedAt&&
          <p className="text-sky-300">Agendadas anteriores · {item.count} · Resultado em {local(item.completedAt)}</p>}
      </li>)}</ol>
      {history?.next&&<button type="button" className={button} disabled={loading}
        onClick={()=>void load(history.next!)}>Ver anteriores</button>}
    </div>}
  </section>;
}
