import {useEffect,useState} from "react";
import {Icon} from "./Visual.js";
import {readRoutineDesk} from "./features/routines/condition-editor.js";
import {z} from "zod";
const missions=z.object({items:z.array(z.object({id:z.string().uuid(),routineId:z.string(),status:z.string()}))});
const steps=z.object({steps:z.array(z.object({status:z.string()}))});
const count=z.number().int().nonnegative();
const cognitive=z.object({items:z.array(z.object({id:z.string().uuid(),title:z.string().max(240),status:z.string(),
 total:count,done:count,running:count,waiting:count})).max(12)});
export const missionLabels:Readonly<Record<string,string>>={RUNNING:"Em execução",PAUSED:"Pausada",BLOCKED:"Bloqueada",QUEUED:"Na fila",
 RECONCILING:"Conferindo resultado",WAITING_INPUT:"Aguardando sua resposta",WAITING_APPROVAL:"Aguardando aprovação",
 WAITING_BUDGET:"Aguardando orçamento",WAITING_EXTERNAL:"Aguardando serviço externo"};
export async function read(path:string,signal:AbortSignal){
 const r=await fetch("/api/v1/"+path,{signal,cache:"no-store"});
 if(!r.ok)throw Error();
 return (await r.json()).data;
}
type Job={id:string;routineId?:string;title?:string;status:string;done?:number;total?:number;running?:number;waiting?:number};
export function useOverview(active:boolean){
 const [jobs,setJobs]=useState<Job[]|null>(),[rows,setRows]=useState<ReturnType<typeof readRoutineDesk>["items"]|null>();
 useEffect(()=>{
  if(!active)return;
  const c=new AbortController(),s=c.signal;
  let timer:number;
  async function refresh(){
   if(!document.hidden)await Promise.all([
    read("routines",s).then(readRoutineDesk).then(d=>{if(!s.aborted)setRows(d.items)}).catch(()=>{if(!s.aborted)setRows(null)}),
    Promise.allSettled([
     read("missions",s).then(async data=>{
      const items:Job[]=missions.parse(data).items.filter(m=>Object.hasOwn(missionLabels,m.status));
      await Promise.all(items.slice(0,2).map(async job=>{
       try{
        const list=steps.parse(await read("missions/"+job.id+"/history-status",s)).steps;
        if(list.length){job.done=list.filter(step=>step.status==="COMPLETED").length;job.total=list.length;}
       }catch{/* No step count without evidence. */}
      }));
      return items;
     }),
     read("missions/cognitive?overview=1",s).then(value=>cognitive.parse(value).items),
    ]).then(([history,current])=>{
     if(s.aborted)return;
     if(history.status==="rejected"&&current.status==="rejected"){setJobs(null);return;}
     setJobs([...(current.status==="fulfilled"?current.value:[]),...(history.status==="fulfilled"?history.value:[])]);
    })
   ]);
   if(!s.aborted)timer=window.setTimeout(refresh,45000);
  }
  void refresh();
  return ()=>{c.abort();clearTimeout(timer)};
 },[active]);
 return {jobs,rows};
}
export async function hasMissionWorkInFlight(signal:AbortSignal){
 const [history,current]=await Promise.all([
  read("missions",signal).then(value=>missions.parse(value).items),
  read("missions/cognitive?overview=1",signal).then(value=>cognitive.parse(value).items),
 ]);
 return [...history,...current].some(m=>["QUEUED","RUNNING","RECONCILING","WAITING_EXTERNAL","RETRY_SCHEDULED"].includes(m.status));
}
export function Overview({data,go}:{data:ReturnType<typeof useOverview>;go:(key:"missions"|"routines"|"memory")=>void}){
 const {jobs,rows}=data;
 const next=rows?.filter(r=>r.enabled&&r.nextDueAt&&!r.expired&&r.approvalStatus==="APPROVED")
  .sort((a,b)=>Date.parse(a.nextDueAt!)-Date.parse(b.nextDueAt!)).slice(0,2);
 return <aside className="overview" aria-label="Painéis de missões e rotinas">
  <section><h2><Icon name="missions"/>Missões Ativas<button onClick={()=>go("missions")}>Ver todas →</button></h2>
   {jobs?.slice(0,2).map(m=><article key={m.id}><strong>{m.title??rows?.find(r=>r.id===m.routineId)?.name??"Missão "+m.id.slice(0,6)}</strong>
    <small>{missionLabels[m.status]??m.status}{m.total&&m.done!==undefined?" · "+m.done+"/"+m.total+" etapas concluídas no plano atual":""}</small></article>)}
   {!jobs?.length&&<p>{jobs===null?"Missões indisponíveis":jobs?"Nenhuma missão ativa.":"Consultando…"}</p>}
  </section>
  <section><h2><Icon name="routines"/>Rotinas Programadas<button onClick={()=>go("routines")}>Ver todas →</button></h2>
   {next?.map(r=><article key={r.id}><strong>{r.name}</strong><small>{new Date(r.nextDueAt!).toLocaleString("pt-BR",{dateStyle:"short",timeStyle:"short"})}</small></article>)}
   {!next?.length&&<p>{rows===null?"Rotinas indisponíveis":rows?"Nenhuma rotina agendada.":"Consultando…"}</p>}
  </section>
  <section><h2><Icon name="memory"/>Memória do A.I.O.N.<button onClick={()=>go("memory")}>Ver detalhes →</button></h2><p>Escolha um projeto para consultar as memórias confirmadas.</p></section>
 </aside>
}
