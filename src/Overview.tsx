import {useEffect,useState} from "react";
import {Icon} from "./Visual.js";
import {readRoutineDesk} from "./features/routines/condition-editor.js";
import {z} from "zod";
const missions=z.object({items:z.array(z.object({id:z.string().uuid(),routineId:z.string(),status:z.string()}))});
const steps=z.object({steps:z.array(z.object({status:z.string()}))});
const labels:Record<string,string>={RUNNING:"Em execução",PAUSED:"Pausada",BLOCKED:"Bloqueada",QUEUED:"Na fila"};
export async function read(path:string,signal:AbortSignal){
 const r=await fetch("/api/v1/"+path,{signal,cache:"no-store"});
 if(!r.ok)throw Error();
 return (await r.json()).data;
}
type Job={id:string;routineId:string;status:string;progress?:number};
export function useOverview(active:boolean){
 const [jobs,setJobs]=useState<Job[]|null>(),[rows,setRows]=useState<ReturnType<typeof readRoutineDesk>["items"]|null>();
 useEffect(()=>{
  if(!active)return;
  const c=new AbortController(),s=c.signal;
  let timer:number;
  async function refresh(){
   if(!document.hidden)await Promise.all([
    read("routines",s).then(readRoutineDesk).then(d=>{if(!s.aborted)setRows(d.items)}).catch(()=>{if(!s.aborted)setRows(null)}),
    read("missions",s).then(async data=>{
     const items:Job[]=missions.parse(data).items.filter(m=>Object.hasOwn(labels,m.status));
     await Promise.all(items.slice(0,2).map(async m=>{
      try{
       const list=steps.parse(await read("missions/"+m.id+"/history-status",s)).steps;
       if(list.length)m.progress=Math.round(100*list.filter(x=>x.status==="COMPLETED").length/list.length);
      }catch{/* No percentage without step data. */}
     }));
     if(!s.aborted)setJobs(items);
    }).catch(()=>{if(!s.aborted)setJobs(null)})
   ]);
   if(!s.aborted)timer=window.setTimeout(refresh,45000);
  }
  void refresh();
  return ()=>{c.abort();clearTimeout(timer)};
 },[active]);
 return {jobs,rows};
}
export function Overview({data,go}:{data:ReturnType<typeof useOverview>;go:(key:"missions"|"routines"|"memory")=>void}){
 const {jobs,rows}=data;
 const next=rows?.filter(r=>r.enabled&&r.nextDueAt&&!r.expired&&r.approvalStatus==="APPROVED")
  .sort((a,b)=>Date.parse(a.nextDueAt!)-Date.parse(b.nextDueAt!)).slice(0,2);
 return <aside className="overview" aria-label="Painéis de missões e rotinas">
  <section><h2><Icon name="missions"/>Missões Ativas<button onClick={()=>go("missions")}>Ver todas →</button></h2>
   {jobs?.slice(0,2).map(m=><article key={m.id}><strong>{rows?.find(r=>r.id===m.routineId)?.name??"Missão "+m.id.slice(0,6)}</strong>
    {m.progress!==undefined&&<div><progress max={100} value={m.progress}/>{m.progress}%</div>}<small>{labels[m.status]}</small></article>)}
   {!jobs?.length&&<p>{jobs===null?"Missões indisponíveis":jobs?"Nenhuma missão ativa.":"Consultando…"}</p>}
  </section>
  <section><h2><Icon name="routines"/>Rotinas Programadas<button onClick={()=>go("routines")}>Ver todas →</button></h2>
   {next?.map(r=><article key={r.id}><strong>{r.name}</strong><small>{new Date(r.nextDueAt!).toLocaleString("pt-BR",{dateStyle:"short",timeStyle:"short"})}</small></article>)}
   {!next?.length&&<p>{rows===null?"Rotinas indisponíveis":rows?"Nenhuma rotina agendada.":"Consultando…"}</p>}
  </section>
  <section><h2><Icon name="memory"/>Memória do A.I.O.N.<button onClick={()=>go("memory")}>Ver detalhes →</button></h2><p>Escolha um projeto para consultar as memórias confirmadas.</p></section>
 </aside>
}
