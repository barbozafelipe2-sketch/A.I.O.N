import {OccurrenceHistory} from "./OccurrenceHistory.js";
import {useEffect,useState} from "react";
import {buildDraft,days,instant,kinds,localValue,supported,type Routine} from "./editor.js";
import {OccurrenceConditions} from "./OccurrenceConditions.js";
import {readRoutineDesk} from "./condition-editor.js";
import {matchesRoutine,routineDisplayStatus,routineLabels,type RoutineFilter} from "./display-status.js";

const field="block w-full min-w-0 rounded-lg border border-slate-600 bg-slate-900 px-2 py-2 text-white";
const button="rounded-lg border border-slate-500 px-3 py-2 disabled:opacity-50";
const primary="rounded-lg bg-sky-400 px-3 py-2 font-semibold text-slate-950 disabled:opacity-50";
const base="/api/v1/routines";

const zone=()=>Intl.DateTimeFormat().resolvedOptions().timeZone;
const date=(value:string)=>new Date(value).toLocaleString("pt-BR",{timeZoneName:"short"});
function summary(r:Routine){
  const s=r.spec.schedule;
  if(s.kind==="ONCE")return date(s.startAt);
  if(s.kind==="INTERVAL")return "A cada "+s.intervalMinutes+" min";
  const when=s.kind==="WEEKLY"?s.weekdays?.map(i=>days[i-1]).join(", "):s.kind==="MONTHLY"?"Dia "+s.dayOfMonth:"Diária";
  return when+" · "+s.localTime+" · "+s.timezone;
}

function Editor({existing,onSave,onClose,busy,coalescing}:{existing?:Routine;coalescing:boolean;onSave:(form:FormData)=>void;onClose:()=>void;busy:boolean}){
  const spec=existing?.spec,s=spec?.schedule;
  const [kind,setKind]=useState<string>(s?.kind??"DAILY"),[late,setLate]=useState(spec?.latePolicy??"SKIP");
  const civil=["DAILY","WEEKLY","MONTHLY"].includes(kind);
  return <form onSubmit={e=>{e.preventDefault();onSave(new FormData(e.currentTarget));}}>
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      <legend className="font-semibold">{existing?"Editar rotina":"Nova rotina"}</legend>
      <p>Contar ocorrências anteriores desta rotina, inclusive as ignoradas ou sem sucesso.</p>
      <label className="block">Nome<input className={field} name="name" required maxLength={120} defaultValue={existing?.name}/></label>
      <label className="block">Frequência<select name="kind" className={field} value={kind} onChange={e=>setKind(e.target.value)}>
        {Object.entries(kinds).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
      <p className="text-slate-300">Início e término no horário do aparelho · {zone()}</p>
      <label className="block">Início<input className={field} type="datetime-local" required name="startAt"
        defaultValue={localValue(s?new Date(s.startAt):new Date(Date.now()+900000))}/></label>
      <label className="block">Término opcional<input className={field} type="datetime-local" name="endAt" defaultValue={s?.endAt?localValue(new Date(s.endAt)):""}/></label>
      {kind==="INTERVAL"&&<label className="block">Intervalo em minutos<input className={field} name="interval" required type="number" min="1" defaultValue={s?.intervalMinutes??60}/></label>}
      {civil&&<>
        <label className="block">Horário da rotina<input className={field} type="time" required name="time" defaultValue={s?.localTime??"09:00"}/></label>
        <label className="block">Fuso da rotina<input className={field} name="timezone" required defaultValue={s?.timezone??zone()}/></label>
        <label className="block">Se o horário não existir<select className={field} name="gap" defaultValue={s?.dstGapPolicy??"SKIP"}>
          <option value="SKIP">Pular o dia</option><option value="FIRST_VALID_SAME_DAY">Usar o próximo horário válido</option></select></label>
        <p>Se o horário se repetir, vale a primeira ocorrência.</p>
      </>}
      {kind==="WEEKLY"&&<fieldset className="flex flex-wrap gap-3"><legend>Dias da semana</legend>
        {days.map((d,i)=><label key={d}><input name="weekday" type="checkbox" value={i+1} defaultChecked={s?.weekdays?.includes(i+1)}/> {d}</label>)}</fieldset>}
      {kind==="MONTHLY"&&<>
        <label className="block">Dia do mês<input className={field} name="day" type="number" required min="1" max="31" defaultValue={s?.dayOfMonth??1}/></label>
        <label className="block">Em meses mais curtos<select className={field} name="monthPolicy" defaultValue={s?.monthDayPolicy??"SKIP"}>
          <option value="SKIP">Pular o mês</option><option value="LAST_DAY">Usar o último dia</option></select></label>
      </>}
      <label className="block">Tolerância de atraso em segundos<input className={field} name="lateness" type="number" min="0" max="2147483647" required defaultValue={spec?.maxLatenessSeconds??1800}/></label>
      <label className="block">Ao recuperar atrasos<select name="latePolicy" className={field} value={late} onChange={e=>setLate(e.target.value)}>
        <option value="SKIP">Ignorar fora da tolerância</option><option value="CATCH_UP_BOUNDED">Limitar a recuperação</option>
        {coalescing&&<option value="COALESCE">Agrupar atrasos em uma execução</option>}</select></label>
      {late==="CATCH_UP_BOUNDED"&&<label className="block">Máximo por recuperação<input className={field} name="limit" type="number" min="1" max="256" defaultValue={spec?.maxCatchUp??1} required/></label>}
      <label className="block"><input type="checkbox" name="confirm" required/> Confirmo a leitura apenas do histórico desta rotina, sem gastos.</label>
      {existing&&<p>Salvar pausa a rotina e exige nova aprovação. Tarefas já criadas mantêm suas permissões até a revogação.</p>}
      <div className="flex flex-wrap gap-2"><button className={primary}>Salvar pausada</button><button type="button" className={button} onClick={onClose}>Voltar</button></div>
    </fieldset>
  </form>;
}

export function RoutineDesk({csrfToken}:{csrfToken:string}){
  const [data,setData]=useState<ReturnType<typeof readRoutineDesk>>(),[revision,reload]=useState(0);
  const [editing,edit]=useState<Routine|"new"|null>(null),[view,filter]=useState<RoutineFilter>("all");
  const [busy,lock]=useState(false),[notice,note]=useState(""),[request,renew]=useState(()=>crypto.randomUUID());
  useEffect(()=>{
    const c=new AbortController();
    void (async()=>{
      try{
        const res=await fetch(base,{credentials:"same-origin",cache:"no-store",signal:c.signal});
        if(!res.ok) throw Error();
        const next=readRoutineDesk((await res.json()).data);
        if(!c.signal.aborted)setData(next);
      }catch{if(!c.signal.aborted){setData(undefined);note("Não foi possível consultar as rotinas. Tente atualizar.");}}
      finally{if(!c.signal.aborted)lock(false);}
    })();
    return ()=>c.abort();
  },[revision]);
  async function save(path:string,body:unknown,message:string,method="POST"){
    lock(true);note("");
    try{
      const res=await fetch(base+path,{method,credentials:"same-origin",headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify(body)});
      if(!res.ok){
        const code=(await res.json().catch(()=>null))?.error?.code;
        if(res.status===409){edit(null);reload(n=>n+1);note("Versão ou autorização indisponível. Confira os dados atualizados e a liberação global.");return false;}
        note(code==="REAUTH_REQUIRED"?"Entre novamente para aprovar ou ativar.":res.status===400?"Confira o calendário, o fuso e o prazo de validade.":"Não foi possível confirmar a alteração.");
        lock(false);return false;
      }
      edit(null);filter("all");note(message);renew(crypto.randomUUID());reload(n=>n+1);return true;
    }catch{lock(false);note("Conexão interrompida. Atualize para conferir antes de repetir.");return false;}
  }
  const existing=editing==="new"?undefined:editing??undefined;
  const pending=view==="review";
  const items=data?.items.filter(r=>matchesRoutine(r,view))??[];
  const conditionPending=data?.conditions.filter(r=>!r.approvalStatus).length??0;
  return <section className="space-y-4 rounded-2xl border border-slate-700 p-4 text-left text-sm" aria-label="Rotinas e aprovações">
    <div className="flex flex-wrap items-center gap-2"><h2 className="mr-auto text-lg font-semibold">Rotinas</h2>
      {!editing&&<><button className={button} disabled={busy} onClick={()=>{note("");reload(n=>n+1);}}>Atualizar</button>
        <button className={primary} disabled={busy||!data} onClick={()=>{note("");renew(crypto.randomUUID());edit("new");}}>Nova rotina</button></>}</div>
    {data&&!data.workerEnabled&&<p className="text-amber-300">Execução automática desligada. Ativar uma rotina não liga o serviço.</p>}
    {notice&&<p role="status">{notice}</p>}
    {editing?<Editor existing={existing} busy={busy} coalescing={data?.coalescingAuthoringAvailable===true} onClose={()=>{edit(null);note("");}} onSave={form=>{
      try{void save(existing?"/"+existing.id:"",buildDraft(form,request,existing,data?.coalescingAuthoringAvailable===true?{allowCoalescing:true}:{}),"Rotina salva. Revise antes de aprovar.",existing?"PATCH":"POST");}
      catch(e){note((e as Error).message);}
    }}/>:data&&<>
      <div className="flex flex-wrap gap-2"><button className={button} aria-pressed={view==="all"} onClick={()=>filter("all")}>Todas</button>
        <button className={button} aria-pressed={view==="active"} onClick={()=>filter("active")}>Agendamentos ativos ({data.items.filter(r=>matchesRoutine(r,"active")).length})</button>
        <button className={button} aria-pressed={pending} onClick={()=>filter("review")}>Aprovações ({data.items.filter(r=>matchesRoutine(r,"review")).length+conditionPending})</button></div>
      {!items.length&&(!pending||!conditionPending)&&<p>{pending?"Nenhuma aprovação pendente.":view==="active"?"Nenhum agendamento ativo.":"Crie uma rotina para começar."}</p>}
      {items.map(r=>{
        const state=routineDisplayStatus(r),s=r.spec.schedule,valid=r.approvalStatus==="APPROVED"&&!r.expired;
        const coalescing=r.spec.latePolicy==="COALESCE";
        const canEnable=!coalescing||data.coalescingActivationAvailable===true;
        const control=(action:string,message:string)=>void save("/"+r.id+"/"+action,{expectedVersion:r.version},message);
        return <article key={r.id+r.version} className="space-y-2 break-words rounded-xl border border-slate-700 p-3">
          <h3 className="font-semibold text-sky-300">{r.name} · v{r.scheduleVersion}</h3>
          <p>{routineLabels[state]} · {summary(r)}</p>
          {r.nextDueAt&&(state==="ACTIVE"?<p>Próximo horário previsto · {date(r.nextDueAt)}</p>:
            (state==="REVIEW"||state==="APPROVED_PAUSED")&&<p>Horário proposto · {date(r.nextDueAt)}</p>)}
          {valid&&r.expiresAt&&<p>Autorizada até {date(r.expiresAt)}</p>}
          {coalescing&&<p>Agrupa ocorrências ainda dentro da tolerância em uma execução. Não repete as vencidas.</p>}
          {state==="REVIEW"&&<details><summary className="cursor-pointer font-semibold">Revisar autorização</summary>
            <p>Contar ocorrências anteriores, inclusive as ignoradas. Somente leitura desta rotina, sem gastos.</p>
            <p>Início · {date(s.startAt)}{s.endAt?" · Término "+date(s.endAt):" · Sem término"}</p>
            <p>Tolerância de {r.spec.maxLatenessSeconds} s{r.spec.maxCatchUp?" · Recuperar até "+r.spec.maxCatchUp:""}</p>
            {s.dstGapPolicy&&<p>Horário inexistente · {s.dstGapPolicy==="SKIP"?"pular":"próximo válido"}. Repetido · usar o primeiro.</p>}
            {s.monthDayPolicy&&<p>Mês curto · {s.monthDayPolicy==="SKIP"?"pular":"último dia"}</p>}
            <form className="space-y-2" onSubmit={e=>{
              e.preventDefault();
              try{
                const expiresAt=instant(String(new FormData(e.currentTarget).get("expiry")));
                if(expiresAt<=new Date().toISOString()||expiresAt<=r.nextDueAt!)throw Error("A validade deve ultrapassar o próximo horário e a data atual.");
                void save("/"+r.id+"/approve",{expectedVersion:r.version,revisionId:r.revisionId,specHash:r.specHash,
                  clientRequestId:crypto.randomUUID(),confirmScope:true,expiresAt},"Aprovada. A rotina permanece pausada até a ativação.");
              }catch(err){note((err as Error).message);}
            }}>
              <label className="block">Aprovar até · {zone()}<input type="datetime-local" name="expiry" className={field} required/></label>
              <button className={primary} disabled={busy}>Aprovar versão {r.scheduleVersion}</button>
            </form></details>}
          {!supported(r)&&<p>Operação indisponível neste painel.</p>}
          <div className="flex flex-wrap gap-2">
            {supported(r)&&<button className={button} disabled={busy} onClick={()=>{renew(crypto.randomUUID());note("");edit(r);}}>Editar</button>}
            {r.enabled?<button className={button} disabled={busy} onClick={()=>control("disable","Pausada. Tarefas já criadas continuam na fila.")}>Pausar</button>:
              valid&&supported(r)&&r.nextDueAt&&canEnable&&<button className={button} disabled={busy} onClick={()=>control("enable","Agendamento ativado.")}>Ativar</button>}
            {r.hasGrants&&<button className={button} disabled={busy} onClick={()=>{if(window.confirm("Pausar e revogar as aprovações de todas as versões? Para reativar, edite e aprove uma nova versão."))control("revoke","Autorizações revogadas.");}}>Revogar acesso</button>}
          </div>
          <OccurrenceHistory routine={r} csrfToken={csrfToken} workerEnabled={data.workerEnabled}
            canRun={r.enabled&&valid&&supported(r)&&!!r.nextDueAt&&!coalescing}/>
        </article>;
      })}
      {view!=="active"&&data.conditionAuthoringAvailable===true&&<OccurrenceConditions
        conditions={data.conditions} sources={data.items.filter(r=>supported(r)&&r.hasGrants
          &&r.approvalStatus==="APPROVED"&&!r.expired)}
        pendingOnly={pending} busy={busy} activationAvailable={data.conditionActivationAvailable===true} submit={save} onNotice={note}/>}
    </>}
  </section>;
}
