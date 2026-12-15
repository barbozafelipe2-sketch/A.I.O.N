import {useEffect,useState} from "react";
import {z} from "zod";

const amount=z.number().int().nonnegative().safe();
const budget=z.object({missionId:z.string().uuid(),version:amount,limitMicrousd:amount,spentMicrousd:amount,reservedMicrousd:amount,
  configuredCeilingMicrousd:amount,canLower:z.boolean(),canIncrease:z.boolean()});
type Budget=z.infer<typeof budget>;
const endpoint="/api/v1/budget/mission";
const dollars=(value:number)=>"US$ "+(value/1_000_000).toFixed(6).replace(/0+$/,"").replace(/\.$/,"").replace(".",",");
function asMicro(value:string){
  const parts=/^(\d{1,9})(?:[.,](\d{1,6}))?$/.exec(value.trim());
  if(!parts)return null;
  const parsed=Number(parts[1])*1_000_000+Number((parts[2]??"").padEnd(6,"0"));
  return Number.isSafeInteger(parsed)?parsed:null;
}

export function MissionBudgetPanel({missionId,csrfToken}:{missionId:string;csrfToken:string}){
  const [state,setState]=useState<Budget|null>(null),[tick,reload]=useState(0);
  const [value,setValue]=useState(""),[pending,setPending]=useState(false),[notice,setNotice]=useState("");
  useEffect(()=>{
    const c=new AbortController();
    setState(null);
    void fetch(endpoint+"?missionId="+encodeURIComponent(missionId),{credentials:"same-origin",cache:"no-store",signal:c.signal})
      .then(async response=>{
        if(!response.ok)throw Error();
        const next=budget.parse((await response.json()).data);
        if(next.missionId!==missionId)throw Error();
        if(!c.signal.aborted)setState(next);
      }).catch(()=>{if(!c.signal.aborted)setNotice("Não foi possível consultar o orçamento.");});
    return ()=>c.abort();
  },[missionId,tick]);
  async function save(){
    const limit=asMicro(value),prior=state;
    if(!prior||pending||limit===null||limit>prior.configuredCeilingMicrousd||limit<prior.spentMicrousd+prior.reservedMicrousd)return;
    const increase=limit>prior.limitMicrousd;
    if(increase&&(!prior.canIncrease||!window.confirm("Autorizar o aumento desta missão de "+dollars(prior.limitMicrousd)+" para "+dollars(limit)+"? O teto global, as autorizações externas e os valores reservados não mudam.")))return;
    setPending(true);setNotice("");
    try{
      const response=await fetch(endpoint,{method:"PATCH",credentials:"same-origin",cache:"no-store",headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify({missionId,expectedVersion:prior.version,limitMicrousd:limit,
          ...(increase?{increaseConsent:{approved:true,previousLimitMicrousd:prior.limitMicrousd}}:{})})});
      const body=await response.json();
      if(!response.ok){
        setNotice(body.error?.code==="REAUTH_REQUIRED"?"Entre novamente no AION para autorizar a alteração.":
          "Alteração não confirmada. Consulte os valores atuais antes de tentar novamente.");
        reload(n=>n+1);
        return;
      }
      const next=budget.parse(body.data);
      if(next.missionId!==missionId)throw Error();
      setState(next);setValue("");setNotice("Orçamento atualizado. Nenhuma operação foi reenviada.");
    }catch{setNotice("Não consegui confirmar a mudança. Consulte o estado atualizado.");reload(n=>n+1);}
    finally{setPending(false);}
  }
  const proposed=asMicro(value),eligible=!!state&&proposed!==null&&proposed!==state.limitMicrousd&&
    proposed<=state.configuredCeilingMicrousd&&proposed>=state.spentMicrousd+state.reservedMicrousd;
  return <details className="space-y-2 rounded border border-slate-700 p-2">
    <summary>Orçamento desta missão</summary>
    {state&&<>
      <p>Limite {dollars(state.limitMicrousd)} · Gasto {dollars(state.spentMicrousd)} · Reservado {dollars(state.reservedMicrousd)}</p>
      <p>Teto configurado {dollars(state.configuredCeilingMicrousd)} · Revisão {state.version}</p>
      {state.canLower&&<form onSubmit={event=>{event.preventDefault();void save();}}>
        <label>Novo limite em dólares <input inputMode="decimal" maxLength={16} value={value}
          onChange={event=>setValue(event.target.value)} disabled={pending}/></label>
        <button type="submit" disabled={!eligible||pending}>Revisar alteração</button>
      </form>}
    </>}
    <button type="button" disabled={pending} onClick={()=>{setNotice("");reload(n=>n+1);}}>Consultar novamente</button>
    {notice&&<p role="status">{notice}</p>}
  </details>;
}
