import {useEffect,useState} from "react";
import {z} from "zod";
import {MissionFilters} from "./MissionFilters.js";
import {missionInGroup,missionPlanProgress,type MissionGroup} from "./mission-progress.js";
import {CognitiveMissionDesk} from "./CognitiveMissionDesk.js";

const goals=["Audit routine history by status","Audit routine history by occurrence type"] as const;
const labels=["Por estado","Por tipo de ocorrência"];
const states={QUEUED:"Na fila",RUNNING:"Em execução",PAUSED:"Pausada",BLOCKED:"Bloqueada",COMPLETED:"Concluída",CANCELLED:"Cancelada"};
const row=z.object({id:z.string().uuid(),status:z.nativeEnum({QUEUED:"QUEUED",RUNNING:"RUNNING",PAUSED:"PAUSED",BLOCKED:"BLOCKED",COMPLETED:"COMPLETED",CANCELLED:"CANCELLED"} as const),version:z.number(),objective:z.enum(goals)});
const list=z.object({items:z.array(row.extend({routineId:z.string()})),workerEnabled:z.boolean()});
const detail=row.extend({planVersion:z.number(),steps:z.array(z.object({key:z.string(),status:z.string()})),
  result:z.object({total:z.string(),groups:z.record(z.string(),z.string())}).nullable()});
const routines=z.object({items:z.array(z.object({id:z.string().uuid(),name:z.string()}))});
const base="/api/v1/missions";
const style="rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white disabled:opacity-50";
async function api(path:string,signal?:AbortSignal,body?:unknown,csrf=""){
  const r=await fetch(path,{signal,cache:"no-store",credentials:"same-origin",...(body?{method:"POST",
    headers:{"content-type":"application/json","x-csrf-token":csrf},body:JSON.stringify(body)}:{})});
  if(!r.ok) throw Error(String(r.status));
  return (await r.json()).data;
}

export function MissionDesk({csrfToken}:{csrfToken:string}){
  const [data,setData]=useState<z.infer<typeof list>>(),[options,setOptions]=useState<z.infer<typeof routines>["items"]>([]);
  const [selected,select]=useState(""),[current,setCurrent]=useState<z.infer<typeof detail>>();
  const [tick,refresh]=useState(0),[busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  const [requestId,setRequestId]=useState(()=>crypto.randomUUID());
  useEffect(()=>{
    const c=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function load(){
      try{
        const [a,b,one]=await Promise.all([api(base,c.signal),api("/api/v1/routines",c.signal),
          selected?api(base+"/"+selected+"/history-status",c.signal):undefined]);
        if(c.signal.aborted)return;
        const parsed=list.parse(a);
        setData(parsed);setOptions(routines.parse(b).items);setCurrent(one?detail.parse(one):undefined);
        if(parsed.workerEnabled && parsed.items.some(m=>["QUEUED","RUNNING"].includes(m.status)))
          timer=setTimeout(()=>refresh(n=>n+1),30000);
      }catch{if(!c.signal.aborted){setCurrent(undefined);setData(undefined);setNotice("Não foi possível consultar as missões. Atualize para tentar novamente.");}}
    }
    void load();
    return ()=>{c.abort();clearTimeout(timer);};
  },[selected,tick]);
  async function send(body:unknown,id?:string){
    setBusy(true);setNotice("");
    try{
      const res=await api(id?base+"/"+id+"/control":base,undefined,body,csrfToken);
      if(!id){select(z.string().uuid().parse(res.taskId));setRequestId(crypto.randomUUID());}
      setCurrent(undefined);
    }catch(e){setNotice(e instanceof Error && e.message==="409"?"A missão mudou. Confira o estado atualizado.":"Não foi possível confirmar a alteração.");}
    finally{setBusy(false);refresh(n=>n+1);}
  }
  const active=current?.id===selected?current:undefined;
  const [group,setGroup]=useState<MissionGroup>("all");
  const visible=data?.items.filter(item=>missionInGroup(item.status,group))??[];
  const progress=missionPlanProgress(active?.steps??[]);
  return <section className="space-y-4 rounded-2xl border border-slate-700 p-4 text-left" aria-label="Missões">
    <div className="flex items-center justify-between"><h2 className="text-lg font-semibold">Missões</h2>
      <button className={style} disabled={busy} onClick={()=>{setNotice("");refresh(n=>n+1);}}>Atualizar</button></div>
    <DocumentMissions tick={tick}/>
    <CognitiveMissionDesk csrfToken={csrfToken}/>
    <h3 className="font-semibold text-blue-100">Auditorias de rotinas</h3>
    {notice&&<p role="alert">{notice}</p>}
    {data&&!data.workerEnabled&&<p role="status" className="text-amber-300">Execução automática desligada. Novas missões ficarão na fila.</p>}
    {data&&!options.length&&<p>Nenhuma rotina disponível para auditoria.</p>}
    {data&&options.length>0&&<form className="flex flex-wrap gap-2" onChange={()=>setRequestId(crypto.randomUUID())}
      onSubmit={e=>{e.preventDefault();const f=new FormData(e.currentTarget);void send({clientRequestId:requestId,
        objective:f.get("goal"),authorizedScope:{routineId:f.get("routine"),read:true}});}}>
      <select className={style+" max-w-full"} aria-label="Rotina" name="routine" disabled={busy}>
        {options.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</select>
      <select className={style} aria-label="Agrupamento" name="goal" disabled={busy}>
        {goals.map((g,i)=><option key={g} value={g}>{labels[i]}</option>)}</select>
      <button className={style} disabled={busy}>Criar auditoria</button>
    </form>}
    {data&&<MissionFilters value={group} onChange={setGroup} items={data.items} disabled={busy}/>}
    {data?.items.length!==undefined&&data.items.length>0&&!visible.length&&<p role="status">Nenhuma auditoria nesta lista para o filtro.</p>}
    <ul className="space-y-2">{visible.map(m=><li key={m.id}><button disabled={busy} className={style+" w-full text-left"}
      aria-pressed={m.id===selected} onClick={()=>select(m.id)}>{options.find(o=>o.id===m.routineId)?.name??"Rotina"} · {labels[goals.indexOf(m.objective)]} · {states[m.status]} · {m.id.slice(0,6)}</button></li>)}</ul>
    {active&&<div className="space-y-2" aria-live="polite">
      <p>Plano {active.planVersion} · {states[active.status]}</p>
      {progress.total>0?<p>{progress.recorded} de {progress.total} etapas registradas no plano vigente.</p>:<p>Este plano ainda não tem etapas para contar.</p>}
      {active.result&&<div><strong>Total de ocorrências · {active.result.total}</strong>
        {Object.entries(active.result.groups).map(([k,v])=><p key={k}>{k} · {v}</p>)}</div>}
      <div className="flex flex-wrap gap-2">{(["pause","resume","cancel"] as const).map(action=>{
        const allowed=action==="pause"?["QUEUED","RUNNING"]:action==="resume"?["PAUSED"]:["PAUSED","QUEUED","RUNNING","BLOCKED"];
        return allowed.includes(active.status)&&<button className={style} key={action} disabled={busy} onClick={()=>{
          if(action!=="cancel"||window.confirm("Cancelar esta missão? As etapas concluídas ficarão no histórico."))
            void send({action,expectedVersion:active.version},active.id);
        }}>{({pause:"Pausar",resume:"Retomar",cancel:"Cancelar"})[action]}</button>;
      })}</div>
    </div>}
  </section>;
}

const documents=z.array(z.object({id:z.string().uuid(),seq:z.number(),phase:z.string(),
  delivery:z.enum(["READY","QUEUED","FAILED"]).nullable(),checkpoints:z.number(),file:z.string().uuid().nullable()}));
function DocumentMissions({tick}:{tick:number}){
  const [items,setItems]=useState<z.infer<typeof documents>>([]);
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    let timer:number|undefined;
    async function read(){
      try{
        const rows=documents.parse(await api("/api/v1/artifacts/document-missions",controller.signal));
        if(controller.signal.aborted)return;
        setItems(rows);setFailed(false);
        if(rows.some(r=>r.delivery==="QUEUED"||["QUEUED","RUNNING"].includes(r.phase)))
          timer=window.setTimeout(()=>void read(),10000);
      }catch{if(!controller.signal.aborted){setItems([]);setFailed(true);}}
    }
    void read();
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[tick]);
  if(failed)return <p role="status">Não consegui consultar os PDFs do chat. Use Atualizar para tentar novamente.</p>;
  if(!items.length)return null;
  return <section aria-label="PDFs do chat" className="space-y-2">
    <h3 className="font-semibold text-blue-100">PDFs do chat</h3>
    {items.map(r=><div key={r.id} className="rounded-xl border border-slate-700 p-3">
      <strong>Pedido {r.seq}</strong> · {r.file?<a className="underline" href={"/api/v1/artifacts/"+r.file+"/download"}>Baixar PDF</a>:
        r.delivery==="FAILED"?"Falha na produção":r.delivery==="QUEUED"?
        (r.checkpoints?"Produzindo PDF · "+r.checkpoints+" etapas salvas":"Aguardando produção"):
        r.phase==="RUNNING"?"Preparando o conteúdo":r.phase==="QUEUED"?"Na fila":
        r.phase==="CANCELLED"?"Cancelada":"Confira a pendência no chat"}
    </div>)}
  </section>;
}
