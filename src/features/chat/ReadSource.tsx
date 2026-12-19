import {useState} from "react";
import {sources} from "../../shared/contracts/chat-source";
export function ReadSource({busy,form}:{busy:boolean;form:string}){
  const [action,setAction]=useState<keyof typeof sources|"">("");
  return <fieldset disabled={busy} className="grid gap-2 text-sm">
    <label>Fonte da mensagem <select form={form} name="readAction" value={action} className="rounded bg-slate-900 p-2" onChange={e=>setAction(e.target.value as typeof action)}>
      <option value="">Sem consulta adicional</option>
      {Object.entries(sources).map(([key,[label]])=><option key={key} value={key}>{label}</option>)}
    </select></label>
    {action&&<div key={action} className="grid gap-2">
      {sources[action].slice(1).map((label,i)=><label key={label}>{label} <input form={form} className="rounded bg-slate-900 p-2" name={i?"readSecond":"readFirst"} required={!label.includes("opcional")} maxLength={i?200:256} type={action==="calendar.list"?"datetime-local":"text"}/></label>)}
      <label><input form={form} type="checkbox" name="readConsent" required/> Autorizo esta consulta e o envio do resultado ao modelo nesta mensagem. Exige login recente.</label>
    </div>}
  </fieldset>;
}
