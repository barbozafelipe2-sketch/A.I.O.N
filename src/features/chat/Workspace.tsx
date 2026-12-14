import {useEffect,useState} from "react";
import {WorkspaceReceiptReview} from "./WorkspaceReceiptReview.js";

const labels={drive:"Drive (JSON)",docs:"Google Docs",sheets:"Google Sheets",gmail:"Gmail",calendar:"Google Calendar",contacts:"Google Contacts"};
const isExport=(service:keyof typeof labels)=>service==="drive"||service==="docs"||service==="sheets";
type Target={service:keyof typeof labels;connected:boolean;folder:string|null};
const endpoint="/api/v1/workspace";
export function Workspace({csrfToken,task}:{csrfToken:string;task?:string}){
  const [targets,setTargets]=useState<Target[]>([]),[busy,setBusy]=useState(false);
  const [notice,setNotice]=useState(""),[saved,setSaved]=useState<{task:string;id:string;receipt:string}>();
  useEffect(()=>{
    const controller=new AbortController();
    void fetch(endpoint,{cache:"no-store",signal:controller.signal}).then(async r=>{
      if(r.ok)setTargets((await r.json()).data);
    }).catch(()=>{});
    return ()=>controller.abort();
  },[]);
  async function act(target:Target,action:"connect"|"revoke"|"export"|"folder"){
    const {service,folder}=target;
    if(action==="export"&&(!task||!folder||!window.confirm(
      "Enviar as fontes da pesquisa "+task+" para "+labels[service]+" na pasta "+folder+"?")))return;
    if(action==="folder"&&!window.confirm("Criar uma pasta privada no Meu Drive para "+labels[service]+"?"))return;
    if(action==="revoke"&&!window.confirm("Revogar o acesso de "+labels[service]+" no Google?"))return;
    setBusy(true);setNotice("");setSaved(undefined);
    try{
      const r=await fetch(endpoint,{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify({service,action,...(action==="export"?{folder,id:task,approve:true}:{})})});
      const {data,error}=await r.json();
      if(!r.ok){
        setNotice(error?.code==="REAUTH_REQUIRED"?"Entre novamente no AION.":
          error?.code==="RECONNECT"?"Reconecte a conta Google.":
          action==="export"?"Gravação não confirmada. Confira a pasta e tente conferir a mesma exportação novamente.":"Operação não confirmada.");
        return;
      }
      if(action==="connect"){window.location.assign(data.url);return;}
      if(action==="folder")setTargets(prev=>prev.map(t=>t.service===service?{...t,folder:data.folder}:t));
      if(action==="revoke")setTargets(prev=>prev.map(t=>t.service===service?{...t,connected:false}:t));
      if(action==="export"&&task)setSaved({task,id:data.id,receipt:data.receipt});
    }catch{setNotice("Resposta indisponível. Confira o estado no Google.");}
    finally{setBusy(false);}
  }
  if(!targets.length)return null;
  return <fieldset disabled={busy} className="grid gap-2">
    <legend>Google · conexões e exportação de fontes</legend>
    <p>Cada serviço solicita consentimento separado. Drive, Docs e Sheets acessam arquivos autorizados para o app; Gmail, Agenda e Contatos têm escopo de leitura. Revogue quando quiser.</p>
    {targets.map(t=><div key={t.service} className="flex flex-wrap gap-2">
      <strong>{labels[t.service]}</strong>
      <button type="button" onClick={()=>void act(t,"connect")}>{t.connected?"Reconectar":"Conectar"}</button>
      {t.connected&&<button type="button" onClick={()=>void act(t,"revoke")}>Revogar</button>}
      {isExport(t.service)&&t.connected&&task&&t.folder&&<>
        <a target="_blank" rel="noreferrer" href={"https://drive.google.com/drive/folders/"+t.folder}>Ver pasta</a>
        <button type="button" onClick={()=>void act(t,"export")}>Exportar ou conferir cópia</button>
      </>}
      {isExport(t.service)&&t.connected&&!t.folder&&<button type="button" onClick={()=>void act(t,"folder")}>Criar ou localizar pasta privada</button>}
    </div>)}
    <WorkspaceReceiptReview csrfToken={csrfToken}/>
    <p role="status">{busy?"Aguarde…":notice}</p>
    {saved&&saved.task===task&&<a className="break-all underline" target="_blank" rel="noreferrer"
      href={"https://drive.google.com/open?id="+saved.id}>Abrir cópia conferida · recibo {saved.receipt}</a>}
  </fieldset>;
}
