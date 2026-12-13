import {useEffect,useRef,useState,type FormEvent} from "react";
import {z} from "zod";

const id=z.string().uuid();
const stepKey=z.enum(["READ","TRANSFORM","VERIFY"]);
const response=z.object({data:z.object({
  version:z.number().int().positive(),status:z.enum(["QUEUED","RUNNING","PAUSED","BLOCKED","COMPLETED","CANCELLED"]),
  completed:z.array(stepKey).max(3),timeline:z.array(z.object({step:stepKey,committedAt:z.string().datetime()})).max(3),verified:z.boolean(),
  guidance:z.enum(["REVIEW_PROOF","READMIT_FROM_CURRENT_SOURCE"]).nullable(),
})});
type Proof=z.infer<typeof response>["data"]&{missionId:string};
const recentResponse=z.object({data:z.object({items:z.array(z.object({id,createdAt:z.string().datetime()})).max(12)})});
type Recent=z.infer<typeof recentResponse>["data"]["items"];
const statuses={QUEUED:"Na fila",RUNNING:"Em execução",PAUSED:"Pausada",BLOCKED:"Bloqueada",COMPLETED:"Concluída",CANCELLED:"Cancelada"};
const steps={READ:"Leitura",TRANSFORM:"Processamento",VERIFY:"Verificação"};
export function MissionProofPane(){
  const [value,setValue]=useState(""),[notice,setNotice]=useState(""),[pending,setPending]=useState(false);
  const [proof,setProof]=useState<Proof|null>(null);
  const [recent,setRecent]=useState<Recent|null>(null),[recentFailed,setRecentFailed]=useState(false);
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    void (async()=>{
      try{
        const res=await fetch("/api/v1/missions/proof-status",{credentials:"same-origin",cache:"no-store",signal:controller.signal});
        if([401,403,404].includes(res.status)&&!controller.signal.aborted){
          active.current?.abort();active.current=null;setProof(null);setPending(false);
        }
        if(!res.ok)throw Error("MISSION_LIST_UNAVAILABLE");
        const parsed=recentResponse.parse(await res.json());
        if(!controller.signal.aborted)setRecent(parsed.data.items);
      }catch{if(!controller.signal.aborted)setRecentFailed(true);}
    })();
    return ()=>controller.abort();
  },[revision]);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  async function lookup(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    await consult(value);
  }
  async function consult(value:string){
    active.current?.abort();setProof(null);setNotice("");setPending(false);
    const missionId=id.safeParse(value.trim());
    if(!missionId.success){setNotice("Informe um identificador de missão válido.");return;}
    const controller=new AbortController();active.current=controller;setPending(true);
    try{
      const res=await fetch("/api/v1/missions/"+missionId.data.toLowerCase()+"/proof-status",
        {credentials:"same-origin",cache:"no-store",signal:controller.signal});
      if(controller.signal.aborted)return;
      if(res.status===401||res.status===403){setNotice("Entre novamente para consultar a missão.");return;}
      if(res.status===404){setNotice("Não encontrei uma prova de missão disponível.");return;}
      if(!res.ok)throw Error("MISSION_LOOKUP_UNAVAILABLE");
      const result=response.parse(await res.json());
      if(!controller.signal.aborted)setProof({...result.data,missionId:missionId.data.toLowerCase()});
    }catch{
      if(!controller.signal.aborted)setNotice("Não consegui consultar a prova. Tente de novo.");
    }finally{
      if(active.current===controller){active.current=null;if(!controller.signal.aborted)setPending(false);}
    }
  }
  function downloadProof(){
    if(!proof)return;
    const summary={schemaVersion:1,classification:"LOCAL_UNSIGNED_SUMMARY",missionId:proof.missionId,
      version:proof.version,status:proof.status,verified:proof.verified,guidance:proof.guidance,timeline:proof.timeline};
    const file=new Blob([JSON.stringify(summary,null,2)+"\n"],{type:"application/json"});
    const url=URL.createObjectURL(file);
    const link=document.createElement("a");
    link.href=url;link.download="aion-prova-"+proof.missionId.slice(0,8)+".json";
    document.body.append(link);link.click();link.remove();
    window.setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  return <section aria-labelledby="mission-proof-heading" className="rounded-lg border border-slate-600 p-4 text-left">
    <h2 id="mission-proof-heading" className="text-lg font-semibold">Prova de missão</h2>
    <p className="text-sm text-slate-300">Acompanhe uma missão de teste existente. Esta tela não inicia tarefas.</p>
    <h3 className="mt-3 font-medium">Missões de teste recentes</h3>
    <button type="button" className="rounded-lg border border-slate-500 px-3 py-2" disabled={recent===null&&!recentFailed}
      onClick={()=>{setRecent(null);setRecentFailed(false);setRevision(previous=>previous+1);}}>Atualizar lista de provas</button>
    {recent===null&&!recentFailed&&<p role="status">Consultando provas recentes…</p>}
    {recentFailed&&<p role="status">A lista está indisponível. Consulte pelo identificador se você o tiver.</p>}
    {recent&&!recent.length&&<p>Nenhuma missão de teste recente.</p>}
    {recent&&recent.length>0&&<ul className="space-y-1">{recent.map(item=><li key={item.id}>
      <button type="button" className="rounded-lg border border-slate-500 px-3 py-2"
        onClick={()=>{setValue(item.id);void consult(item.id);}}>Prova {item.id.slice(0,8)} · {new Date(item.createdAt).toLocaleString("pt-BR")}</button>
    </li>)}</ul>}
    <form onSubmit={e=>void lookup(e)} className="mt-3 space-y-2">
      <label className="block">Identificador da missão<input required maxLength={36} autoComplete="off" value={value}
        className="block w-full rounded border border-slate-500 bg-slate-900 px-2 py-1 text-white"
        onChange={e=>{active.current?.abort();active.current=null;setPending(false);setProof(null);setNotice("");setValue(e.target.value);}}/></label>
      <button type="submit" disabled={pending} className="rounded-lg border border-slate-500 px-3 py-2">{pending?"Consultando…":"Consultar prova"}</button>
    </form>
    {notice&&<p role="status" className="mt-3 text-amber-300">{notice}</p>}
    {proof&&<section aria-label="Resultado da consulta" className="mt-3 space-y-1">
      <p role="status">Estado: {proof.status==="COMPLETED"&&!proof.verified?"Encerrada sem prova verificada":statuses[proof.status]}.</p>
      <p>{proof.verified?"Prova verificada.":"Prova não verificada."}</p>
      {proof.timeline.length>0?<ul aria-label="Etapas registradas">{proof.timeline.map(event=>
        <li key={event.step}>{steps[event.step]} · <time dateTime={event.committedAt}>{new Date(event.committedAt).toLocaleString("pt-BR")}</time></li>)}</ul>:
        <p>Nenhuma etapa registrada.</p>}
      {proof.guidance==="REVIEW_PROOF"&&<p>A evidência precisa de revisão antes de considerar a missão concluída.</p>}
      {proof.guidance==="READMIT_FROM_CURRENT_SOURCE"&&<p>A origem mudou. Para executar novamente, será preciso iniciar uma nova missão com a versão atual.</p>}
      <button type="button" onClick={downloadProof} className="rounded-lg border border-slate-500 px-3 py-2">Baixar resumo da prova</button>
      <p className="text-sm text-slate-300">Arquivo local sem assinatura, conteúdo da origem ou dados da conta.</p>
    </section>}
  </section>;
}
