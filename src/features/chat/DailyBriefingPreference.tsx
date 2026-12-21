import {useEffect,useRef,useState} from "react";

type Preference={available:boolean;enabled:boolean};
const endpoint="/api/v1/preferences/daily-briefing";

export function DailyBriefingPreference({csrfToken}:{csrfToken:string}){
  const [value,setValue]=useState<Preference|null>(null);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  async function update(enabled?:boolean){
    if(request.current)return;
    const active=new AbortController();
    request.current=active;
    setBusy(true);setNotice("");
    try{
      const response=await fetch(endpoint,{
        credentials:"same-origin",cache:"no-store",signal:AbortSignal.any([active.signal,AbortSignal.timeout(12000)]),
        ...(enabled===undefined?{}:{
          method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},
          body:JSON.stringify({enabled}),
        }),
      });
      const body=await response.json() as {data?:Preference;error?:{code?:string}};
      if(!response.ok||typeof body.data?.enabled!=="boolean"||typeof body.data.available!=="boolean"){
        throw Error(body.error?.code??"UNAVAILABLE");
      }
      if(!active.signal.aborted){
        setValue(body.data);
        if(enabled!==undefined)setNotice(body.data.enabled?"Briefing ativado no chat e nas notificações internas.":"Briefing desativado.");
      }
    }catch(error){
      if(!active.signal.aborted)setNotice(error instanceof Error&&error.message==="REAUTH_REQUIRED"
        ?"Entre de novo na sua conta para ativar o briefing."
        :"Não deu para confirmar a preferência. Tente novamente.");
    }finally{
      if(request.current===active)request.current=null;
      if(!active.signal.aborted)setBusy(false);
    }
  }
  return <div className="text-sm space-y-1">
    {value===null
      ? <button type="button" disabled={busy} onClick={()=>void update()}>Configurar briefing diário</button>
      : <>
          <p>Briefing às 8h de Nova York, no chat e nas notificações internas. Avisos no aparelho exigem consentimento de push separado.</p>
          {(value.available||value.enabled)&&
            <button type="button" disabled={busy} aria-pressed={value.enabled} onClick={()=>void update(!value.enabled)}>
              {value.enabled?"Desativar briefing":"Ativar briefing"}
            </button>}
          {!value.available&&<p>O agendamento ainda não está disponível neste ambiente.</p>}
        </>}
    {notice&&<p role="status">{notice}</p>}
  </div>;
}
