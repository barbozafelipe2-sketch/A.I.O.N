import {useId,useRef,useState,type FormEvent} from "react";
import type {UserSettings} from "../settings/settings-client.js";

const field="block w-full rounded-lg border border-slate-600 bg-slate-950 px-3 py-2 text-sm";
const options=[{id:"sonnet",label:"Min",model:"Sonnet"},{id:"opus",label:"Max",model:"Opus"}] as const;
type Worker=(typeof options)[number]["id"];

export function ChatRunnerControl({plan,csrfToken}:{plan:UserSettings["runnerPlan"];csrfToken:string}){
  const id=useId(), request=useRef<string|undefined>(undefined), inFlight=useRef(false);
  const [choice,select]=useState<Worker|null>(null),[expanded,show]=useState(false);
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  const worker=choice==="sonnet"&&plan?choice:choice==="opus"&&plan?.opusAvailable?choice:null;
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(!worker||!plan?.recentReauth||inFlight.current)return;
    const form=new FormData(event.currentTarget),read=(name:string)=>String(form.get(name)??"").trim();
    inFlight.current=true;setBusy(true);setNotice("");
    const operation=request.current??=crypto.randomUUID();
    try{
      const response=await fetch("/api/v1/missions/cognitive/operator-plan",{method:"POST",credentials:"same-origin",
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify({
          operation,worker,branch:read("branch"),baseSha:read("baseSha"),
          files:read("files").split("\n").map(file=>file.trim()).filter(Boolean),
          prompt:read("prompt"),referenceCredits:Number(read("referenceCredits")),
        })});
      const body=await response.json();
      if(!response.ok||body?.data?.plan?.operation!==operation){
        setNotice(body?.error?.code==="RUNNER_OFF"?"Runner desligado em Configurações.":
          body?.error?.code==="REAUTH_REQUIRED"?"Confirme sua conta para continuar.":
          "Não consegui preparar o plano. Confira os campos e a configuração do Runner.");
        return;
      }
      const url=URL.createObjectURL(new Blob([JSON.stringify(body.data.plan,null,2)],{type:"application/json"}));
      const link=document.createElement("a");
      link.href=url;link.download="aion-runner-"+operation+".json";document.body.append(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
      setNotice("Plano baixado. Nenhuma execução iniciada.");
    }catch{setNotice("Não consegui baixar o plano. Nenhuma execução foi solicitada.");}
    finally{inFlight.current=false;setBusy(false);}
  }

  return <section aria-label="Runner no chat" className="grid gap-1 text-sm">
    <fieldset aria-describedby={id+"-status"} className="flex flex-wrap items-center gap-2">
      <legend className="sr-only">Worker</legend>
      <span aria-hidden="true" className="font-medium">Worker</span>
      {options.map(option=><label className="block" key={option.id}>
        <input type="radio" name={id} className="peer sr-only" value={option.id} aria-label={option.label+" ("+option.model+")"}
          checked={worker===option.id} disabled={busy||!plan||(option.id==="opus"&&!plan.opusAvailable)}
          onChange={()=>{request.current=undefined;select(option.id);setNotice("");}}/>
        <span className="flex min-h-11 min-w-12 cursor-pointer items-center justify-center rounded-lg border border-slate-600 px-2 peer-checked:border-sky-400 peer-checked:bg-sky-950 peer-focus-visible:ring-2 peer-focus-visible:ring-sky-300 peer-disabled:cursor-not-allowed peer-disabled:opacity-50">{option.label}</span>
      </label>)}
      {plan&&<button type="button" className="min-h-11 rounded-lg border border-slate-600 px-3" disabled={!worker||busy}
        aria-expanded={expanded} aria-controls={id+"-plan"} onClick={()=>show(!expanded)}>{expanded?"Fechar plano":"Preparar plano"}</button>}
    </fieldset>
    <p id={id+"-status"} className="text-xs text-slate-300">{!plan?"Runner ligado, mas não configurado neste ambiente.":
      "Min: Sonnet · Max: Opus"+(!plan.opusAvailable?" (indisponível)":"")}</p>
    <div id={id+"-plan"} hidden={!expanded||!plan||!worker}>
      {expanded&&plan&&worker&&<form onSubmit={e=>void submit(e)} onChange={()=>{request.current=undefined;}} className="max-h-[35dvh] space-y-2 overflow-y-auto rounded-lg border border-slate-600 p-3">
        <p>Este formulário prepara um plano para {plan.repo}. Para executar, use Missões. A Netlify pode cobrar acima da reserva.</p>
        {!plan.recentReauth&&<p role="status">Confirme sua conta antes de preparar o plano.</p>}
        <fieldset disabled={busy||!plan.recentReauth} className="space-y-2">
          <legend className="sr-only">Plano do Runner</legend>
          <label className="block">Branch-base do ambiente de revisão<input className={field} name="branch" maxLength={91} required/></label>
          <label className="block">SHA completo da base<input className={field} name="baseSha" minLength={40} maxLength={40} required/></label>
          <label className="block">Arquivos permitidos (um por linha)<textarea className={field} name="files" rows={2} maxLength={12400} required/></label>
          <label className="block">Instrução (sem dados pessoais ou chaves)<textarea className={field} name="prompt" rows={3} maxLength={10000} required/></label>
          <label className="block">Créditos de referência (não é teto)<input className={field} name="referenceCredits" type="number" min="0.01" step="0.01" required/></label>
          <button type="submit" className="min-h-11 rounded-lg border border-sky-500 px-3">{busy?"Preparando…":"Baixar plano do Runner"}</button>
        </fieldset>
      </form>}
    </div>
    {notice&&<p role="status">{notice}</p>}
  </section>;
}
