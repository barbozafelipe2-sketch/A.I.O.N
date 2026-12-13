import {useEffect,useRef,useState,type FormEvent} from "react";
import {z} from "zod";

const id=z.string().uuid();
const response=z.object({data:z.object({
  status:z.enum(["QUEUED","RUNNING","PAUSED","BLOCKED","COMPLETED","CANCELLED"]),
  completed:z.array(z.enum(["READ","TRANSFORM","VERIFY"])).max(3),verified:z.boolean(),
  guidance:z.enum(["REVIEW_PROOF","READMIT_FROM_CURRENT_SOURCE"]).nullable(),
})});
type Proof=z.infer<typeof response>["data"];
const statuses={QUEUED:"Na fila",RUNNING:"Em execução",PAUSED:"Pausada",BLOCKED:"Bloqueada",COMPLETED:"Concluída",CANCELLED:"Cancelada"};
const steps={READ:"Leitura",TRANSFORM:"Processamento",VERIFY:"Verificação"};
export function MissionProofPane(){
  const [value,setValue]=useState(""),[notice,setNotice]=useState(""),[pending,setPending]=useState(false);
  const [proof,setProof]=useState<Proof|null>(null);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  async function lookup(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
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
      if(!controller.signal.aborted)setProof(result.data);
    }catch{
      if(!controller.signal.aborted)setNotice("Não consegui consultar a prova. Tente de novo.");
    }finally{
      if(active.current===controller){active.current=null;if(!controller.signal.aborted)setPending(false);}
    }
  }
  return <section aria-labelledby="mission-proof-heading" className="rounded-lg border border-slate-600 p-4 text-left">
    <h2 id="mission-proof-heading" className="text-lg font-semibold">Prova de missão</h2>
    <p className="text-sm text-slate-300">Acompanhe uma missão de teste existente. Esta tela não inicia tarefas.</p>
    <form onSubmit={e=>void lookup(e)} className="mt-3 space-y-2">
      <label className="block">Identificador da missão<input required maxLength={36} autoComplete="off" value={value}
        className="block w-full rounded border border-slate-500 bg-slate-900 px-2 py-1 text-white"
        onChange={e=>{active.current?.abort();active.current=null;setPending(false);setProof(null);setNotice("");setValue(e.target.value);}}/></label>
      <button type="submit" disabled={pending} className="rounded-lg border border-slate-500 px-3 py-2">{pending?"Consultando…":"Consultar prova"}</button>
    </form>
    {notice&&<p role="status" className="mt-3 text-amber-300">{notice}</p>}
    {proof&&<section aria-label="Resultado da consulta" className="mt-3 space-y-1">
      <p role="status">Estado: {statuses[proof.status]}.</p>
      <p>{proof.verified?"Prova verificada.":"Prova não verificada."}</p>
      <p>{proof.completed.length?"Etapas registradas: "+proof.completed.map(step=>steps[step]).join(", ")+".":"Nenhuma etapa registrada."}</p>
      {proof.guidance==="REVIEW_PROOF"&&<p>A evidência precisa de revisão antes de considerar a missão concluída.</p>}
      {proof.guidance==="READMIT_FROM_CURRENT_SOURCE"&&<p>A origem mudou. Para executar novamente, será preciso iniciar uma nova missão com a versão atual.</p>}
    </section>}
  </section>;
}
