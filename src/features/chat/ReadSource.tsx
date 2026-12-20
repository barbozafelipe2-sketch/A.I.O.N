import {suggestRead} from "../../shared/contracts/automatic-tools";
import {useState} from "react";
import {sources} from "../../shared/contracts/chat-source";

export function ReadSource({busy,form,draft}:{busy:boolean;form:string;draft:string}){
  const [dismissed,setDismissed]=useState("");
  const suggested=suggestRead(draft);
  if(!suggested)return null;
  const {action}=suggested,key=JSON.stringify([draft,suggested]);
  if(dismissed===key)return null;
  return <fieldset disabled={busy} className="chat-source">
    <legend>Consulta sugerida: {sources[action][0]}</legend>
    <input type="hidden" form={form} name="readAction" value={action}/>
    <div key={key} className="source-fields">
      {sources[action].slice(1).map((label,i)=><label key={label}>{label} <input form={form} className="rounded bg-slate-900 p-2" defaultValue={i?suggested.second:suggested.first} name={i?"readSecond":"readFirst"} required={!label.includes("opcional")} maxLength={i?200:256} type={action==="calendar.list"?"datetime-local":"text"}/></label>)}
      {action==="drive.list"&&<label className="source-consent"><input form={form} type="checkbox" name="readFollowUp" value="docs.get" defaultChecked={suggested.followUp==="docs.get"}/> Abrir o documento Google Docs se houver um único resultado com o nome exato.</label>}
      {action==="github.commits"&&<label className="source-consent"><input form={form} type="checkbox" name="readFollowUp" value="github.checks" defaultChecked={suggested.followUp==="github.checks"}/> Consultar também os checks do commit mais recente retornado.</label>}
      <label className="source-consent"><input form={form} type="checkbox" name="readConsent" required/> Autorizo esta consulta e o envio do resultado ao modelo nesta mensagem. Exige login recente.</label>
    </div>
    <button type="button" className="min-h-11 underline" onPointerDown={event=>event.preventDefault()} onClick={()=>setDismissed(key)}>Enviar sem consultar</button>
  </fieldset>;
}
