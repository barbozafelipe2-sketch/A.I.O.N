import {useEffect,useState} from "react";
import {IntegrationStatus} from "./IntegrationStatus.js";
import {WorkspaceReceiptReview} from "./WorkspaceReceiptReview.js";

const labels={drive:"Drive (JSON)",docs:"Google Docs",sheets:"Google Sheets",gmail:"Gmail",calendar:"Google Calendar",contacts:"Google Contacts"};
const isExport=(service:keyof typeof labels)=>service==="drive"||service==="docs"||service==="sheets";
type Consent="NONE"|"READ_ONLY"|"READ_WRITE"|"APP_FILES"|"RECONNECT";
type Target={service:keyof typeof labels;connected:boolean;folder:string|null;consent:Consent;separateWriteConsent:boolean;missionWriteConfigured:boolean;disconnectMode?:"LOCAL"|"PROVIDER"};
const endpoint="/api/v1/workspace";
export function Workspace({csrfToken,task,showProviderStatus=false}:{csrfToken:string;task?:string;showProviderStatus?:boolean}){
  const [tick,refresh]=useState(0),[failed,setFailed]=useState(false),[loaded,setLoaded]=useState(false);
  const [targets,setTargets]=useState<Target[]>([]),[busy,setBusy]=useState(false);
  const [notice,setNotice]=useState(""),[saved,setSaved]=useState<{task:string;id:string;receipt:string}>();
  useEffect(()=>{
    const controller=new AbortController();
    void fetch(endpoint,{cache:"no-store",signal:controller.signal}).then(async r=>{
      if(!r.ok)throw Error();
      const rows=(await r.json()).data;
      if(!Array.isArray(rows))throw Error();
      if(!controller.signal.aborted){setTargets(rows);setLoaded(true);setFailed(false);}
    }).catch(()=>{if(!controller.signal.aborted){setFailed(true);setTargets([]);}});
    return ()=>controller.abort();
  },[tick]);
  async function act(target:Target,action:"verify"|"connect"|"revoke"|"export"|"folder",mode:"read"|"write"="read"){
    const {service,folder}=target;
    if(action==="export"&&(!task||!folder||!window.confirm(
      "Enviar as fontes da pesquisa "+task+" para "+labels[service]+" na pasta "+folder+"?")))return;
    if(action==="folder"&&!window.confirm("Criar uma pasta privada no Meu Drive para "+labels[service]+"?"))return;
    if(action==="revoke"&&!window.confirm(target.disconnectMode==="LOCAL"
      ?"Desconectar "+labels[service]+" deste AION? A permissão do projeto Google permanece na sua conta."
      :"Revogar o acesso de "+labels[service]+" no Google?"))return;
    setBusy(true);setNotice("");setSaved(undefined);
    try{
      const r=await fetch(endpoint,{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify({service,action,...(action==="connect"?{mode}:{}),...(action==="export"?{folder,id:task,approve:true}:{})})});
      const {data,error}=await r.json();
      if(!r.ok){
        setNotice(error?.code==="REAUTH_REQUIRED"?"Entre novamente no AION.":
          error?.code==="RECONNECT"?"Reconecte a conta Google.":
          action==="verify"?"Leitura não confirmada. Confira as permissões e tente novamente.":action==="export"?"Gravação não confirmada. Confira a pasta e tente conferir a mesma exportação novamente.":"Operação não confirmada.");
        return;
      }
      if(action==="verify"&&data.read===true&&data.service===service)setNotice(labels[service]+" · leitura de metadados "+(isExport(service)?"do Drive ":"")+"confirmada em "+new Date(data.checkedAt).toLocaleString()+". Escrita não testada.");
      if(action==="revoke")refresh(n=>n+1);
      if(action==="connect"){window.location.assign(data.url);return;}
      if(action==="folder")setTargets(prev=>prev.map(t=>t.service===service?{...t,folder:data.folder}:t));
      if(action==="revoke"){
        setTargets(prev=>prev.map(t=>t.service===service?{...t,connected:false,consent:"NONE"}:t));
        setNotice(data.providerRevoked===false?"Conexão removida do AION. Para revogar todas as permissões compartilhadas do projeto, use sua conta Google.":"Acesso revogado.");
      }
      if(action==="export"&&task)setSaved({task,id:data.id,receipt:data.receipt});
    }catch{setNotice("Resposta indisponível. Confira o estado no Google.");}
    finally{setBusy(false);}
  }
  if(!targets.length&&!showProviderStatus)return null;
  return <fieldset disabled={busy} className="grid gap-2">
    <legend>{showProviderStatus?"Integrações e recibos":"Google · conexões e exportação de fontes"}</legend>
    {showProviderStatus&&<IntegrationStatus key={tick}/>}
    <p>Cada serviço pede consentimento separado. Gmail e Agenda começam por leitura; escrita pede uma nova autorização no Google. Drive, Docs e Sheets acessam arquivos autorizados para o app.</p>
    {showProviderStatus&&<><p role="status">{failed?"Consulta de conexões indisponível.":!loaded?"Consultando conexões…":!targets.length?"Nenhum serviço Google configurado.":""}</p>
      <button type="button" onClick={()=>{setNotice("");setLoaded(false);setFailed(false);setTargets([]);refresh(n=>n+1);}}>Atualizar conexões</button></>}
    {targets.map(t=><div key={t.service} className="flex flex-wrap gap-2">
      <strong>{labels[t.service]}</strong>
      <span>{t.consent==="READ_WRITE"?"Leitura e escrita autorizadas no Google":
        t.consent==="READ_ONLY"?"Somente leitura autorizada no Google":t.consent==="APP_FILES"?"Acesso a arquivos do app":
        t.consent==="RECONNECT"?"Reconexão necessária":"Não conectado"}</span>
      <button type="button" onClick={()=>void act(t,"connect",t.consent==="READ_WRITE"?"write":"read")}>{t.connected?"Reconectar":"Conectar"}</button>
      {t.separateWriteConsent&&t.consent==="READ_ONLY"&&
        <button type="button" onClick={()=>void act(t,"connect","write")}>Autorizar escrita no Google</button>}
      {t.separateWriteConsent&&t.consent==="READ_WRITE"&&!t.missionWriteConfigured&&<span>Escrita em missões desativada.</span>}
      {showProviderStatus&&t.connected&&t.consent!=="RECONNECT"&&<button type="button" onClick={()=>void act(t,"verify")}>Testar leitura de {isExport(t.service)?"metadados do Drive":labels[t.service]}</button>}
      {t.connected&&<button type="button" onClick={()=>void act(t,"revoke")}>{t.disconnectMode==="LOCAL"?"Desconectar do AION":"Revogar"}</button>}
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
