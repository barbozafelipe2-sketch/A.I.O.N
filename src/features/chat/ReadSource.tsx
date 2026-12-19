import {Icon} from "../../Visual";
import {suggestRead} from "../../shared/contracts/automatic-tools";
import {useState} from "react";
import {sources} from "../../shared/contracts/chat-source";
export function ReadSource({busy,form,draft}:{busy:boolean;form:string;draft:string}){
  const [choice,setChoice]=useState<keyof typeof sources|""|"auto">("auto");
  const suggested=choice==="auto"?suggestRead(draft):undefined;
  const action=choice==="auto"?suggested?.action??"":choice;
  return <fieldset disabled={busy} className="chat-source">
    <input type="hidden" form={form} name="readAction" value={action}/>
    <label className="source-row"><Icon name="memory"/><span>Fonte da mensagem</span><span className="source-choice"><select form={form} name="sourceChoice" value={choice} className="rounded bg-slate-900 p-2" onChange={e=>setChoice(e.target.value as typeof choice)}>
      <option value="auto">Automática{suggested?" · "+sources[suggested.action][0]:""}</option>
      <option value="">Sem consulta adicional</option>
      {Object.entries(sources).map(([key,[label]])=><option key={key} value={key}>{label}</option>)}
    </select><Icon name="down"/></span></label>
    {action&&<div key={JSON.stringify([choice,suggested])} className="source-fields">
      {sources[action].slice(1).map((label,i)=><label key={label}>{label} <input form={form} className="rounded bg-slate-900 p-2" defaultValue={i?suggested?.second:suggested?.first} name={i?"readSecond":"readFirst"} required={!label.includes("opcional")} maxLength={i?200:256} type={action==="calendar.list"?"datetime-local":"text"}/></label>)}
      <label className="source-consent"><input form={form} type="checkbox" name="readConsent" required/> Autorizo esta consulta e o envio do resultado ao modelo nesta mensagem. Exige login recente.</label>
    </div>}
  </fieldset>;
}
