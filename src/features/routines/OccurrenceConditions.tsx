import {useRef,useState} from "react";
import {buildConditionDraft,type ConditionRoutine} from "./condition-editor.js";
import {instant,type Routine} from "./editor.js";

const field="block w-full min-w-0 rounded-lg border border-slate-600 bg-slate-900 px-2 py-2 text-white";
const button="rounded-lg border border-slate-500 px-3 py-2 disabled:opacity-50";
type Submit=(path:string,body:unknown,message:string,method?:string)=>Promise<boolean>;
export function OccurrenceConditions({conditions,sources,pendingOnly,busy,activationAvailable=false,submit,onNotice}:{
  conditions:readonly ConditionRoutine[];sources:readonly Routine[];pendingOnly:boolean;
  busy:boolean;activationAvailable?:boolean;submit:Submit;onNotice:(message:string)=>void;
}){
  const [editing,edit]=useState<ConditionRoutine|"new"|null>(null);
  const request=useRef("");
  const approvals=useRef(new Map<string,{expiresAt:string;requestId:string}>());
  const start=(value:ConditionRoutine|"new")=>{request.current=crypto.randomUUID();edit(value);};
  const existing=editing==="new"?undefined:editing??undefined;
  const sourceName=(id:string)=>sources.find(item=>item.id===id)?.name??"Origem não disponível";
  return <section aria-label="Rotinas por condição" className="space-y-3">
    {!pendingOnly&&<button type="button" className={button} disabled={busy||!!editing||!sources.length}
      onClick={()=>start("new")}>Nova rotina por condição</button>}
    {editing&&<form className="space-y-2" onSubmit={e=>{
      e.preventDefault();
      try{
        const values=buildConditionDraft(new FormData(e.currentTarget),request.current,sources.map(item=>item.id),existing);
        void submit(existing?"/"+existing.id:"",values,"Condição salva e pausada. Revise antes de aprovar.",existing?"PATCH":"POST").then(saved=>{if(saved)edit(null);});
      }catch(error){onNotice((error as Error).message);}
    }}>
      <fieldset disabled={busy} className="space-y-2">
        <legend className="font-semibold">{existing?"Editar condição":"Nova condição"}</legend>
        <label className="block">Nome<input name="name" required maxLength={120} className={field} defaultValue={existing?.name}/></label>
        <label className="block">Rotina de origem<select name="sourceRoutineId" required className={field}
          defaultValue={existing?.spec.schedule.condition.routineId??""}>
          <option value="">Escolha a rotina</option>
          {sources.map(source=><option value={source.id} key={source.id}>{source.name}</option>)}
        </select></label>
        <label className="block">Conclusões verificadas para disparar<input type="number" name="threshold" required
          min={1} max={100000} step={1} className={field} defaultValue={existing?.spec.schedule.condition.threshold??1}/></label>
        <label className="block"><input type="checkbox" name="confirm" required/> Confirmo apenas a leitura das conclusões desta origem, sem gastos.</label>
        <div className="flex flex-wrap gap-2"><button className={button}>Salvar pausada</button>
          <button type="button" className={button} onClick={()=>edit(null)}>Voltar</button></div>
      </fieldset>
    </form>}
    {conditions.filter(item=>!pendingOnly||!item.approvalStatus).map(item=>{
      const c=item.spec.schedule.condition;
      return <article key={item.id+item.version} className="space-y-2 rounded-xl border border-slate-700 p-3">
        <h3 className="font-semibold">{item.name} · v{item.scheduleVersion}</h3>
        <p>{item.approvalStatus==="REVOKED"?"Revogada":item.expired?"Aprovação vencida":
          item.enabled?"Ativa":item.approvalStatus==="APPROVED"?"Aprovada e pausada":"Pausada"}</p>
        <p>{sourceName(c.routineId)} · {c.threshold} conclusões verificadas</p>
        {!pendingOnly&&<button type="button" className={button} disabled={busy||!!editing||!sources.length} onClick={()=>start(item)}>Editar</button>}
        {!item.approvalStatus&&<details><summary>Revisar autorização</summary>
          <form className="space-y-2" onSubmit={e=>{
            e.preventDefault();
            try{
              const data=new FormData(e.currentTarget);
              const expiresAt=instant(String(data.get("expiry")));
              if(!data.has("confirm")||expiresAt<=new Date().toISOString())throw Error("Confirme o acesso e escolha uma validade futura.");
              const key=item.id+"@"+item.version;
              const old=approvals.current.get(key);
              const clientRequestId=old?.expiresAt===expiresAt?old.requestId:crypto.randomUUID();
              approvals.current.set(key,{expiresAt,requestId:clientRequestId});
              void submit("/"+item.id+"/approve",{expectedVersion:item.version,revisionId:item.revisionId,specHash:item.specHash,
                clientRequestId,confirmScope:true,expiresAt},"Condição aprovada. Continua pausada.");
            }catch(error){onNotice((error as Error).message);}
          }}>
            <label className="block">Aprovar até<input type="datetime-local" name="expiry" className={field} required/></label>
            <label className="block"><input type="checkbox" name="confirm" required/> Confirmo somente a leitura da origem indicada.</label>
            <button className={button} disabled={busy}>Aprovar versão {item.scheduleVersion}</button>
          </form></details>}
        {item.enabled&&<button type="button" className={button} disabled={busy} onClick={()=>
          void submit("/"+item.id+"/disable",{expectedVersion:item.version},"Condição pausada.")}>Pausar</button>}
        {activationAvailable&&!pendingOnly&&!item.enabled&&item.approvalStatus==="APPROVED"&&
          item.expired===false&&sources.some(source=>source.id===c.routineId)&&
          <button type="button" className={button} disabled={busy} onClick={()=>
            void submit("/"+item.id+"/enable",{expectedVersion:item.version},"Condição ativada.")}>Ativar</button>}
        {item.hasGrants&&<button type="button" className={button} disabled={busy} onClick={()=>{
          if(window.confirm("Pausar e revogar as aprovações desta condição?"))
            void submit("/"+item.id+"/revoke",{expectedVersion:item.version},"Autorizações revogadas.");
        }}>Revogar acesso</button>}
      </article>;
    })}
  </section>;
}
