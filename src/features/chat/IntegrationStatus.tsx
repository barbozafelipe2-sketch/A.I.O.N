import {diagnosticDeadline} from "./diagnostic-deadline.js";
import {integrationBlockReasons} from "./integration-block-reasons.js";
import {useEffect,useState} from "react";

const labels:Record<string,string>={
  drive:"Google Drive",docs:"Google Docs",sheets:"Google Sheets",gmail:"Gmail",
  calendar:"Google Calendar",contacts:"Google Contacts",gateway:"Netlify AI Gateway",
  search:"Pesquisa web",github:"Leitura GitHub",githubApp:"GitHub App vinculado",githubCommit:"Commit direto GitHub (sem Runner)",paidChat:"Chat com execução paga",chatReads:"Leituras externas no chat",chatSearch:"Pesquisa no chat",missionQueue:"Fila de ferramentas de missões",image:"Imagens",runner:"Netlify Agent Runner",narration:"Voz da ElevenLabs",push:"Web Push",
};
const consent:Record<string,string>={
  NONE:"Sem autorização local",READ_ONLY:"Autorização local de leitura",
  READ_WRITE:"Autorização local de leitura e escrita",APP_FILES:"Autorização local para arquivos do app",
  RECONNECT:"Reconexão necessária",
};
type Snapshot={
  snapshotAt:string;dispatchEnabled:boolean|null;workspacePending:number;
  google:{service:string;configured:boolean;consent:string}[];
  providers:{id:string;configured:boolean;pending?:number;assisted?:boolean;blocked?:string|null}[];
};

export function IntegrationStatus(){
  const [snapshot,setSnapshot]=useState<Snapshot>();
  const [attempt,setAttempt]=useState(0);
  const [unavailable,setUnavailable]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    void diagnosticDeadline(async signal=>{
      const response=await fetch("/api/v1/integrations/status",{cache:"no-store",signal});
      if(!response.ok)throw Error("STATUS_UNAVAILABLE");
      return await response.json() as {data:Snapshot};
    },controller.signal,8000).then(body=>{if(!controller.signal.aborted){setSnapshot(body.data);setUnavailable(false);}}).catch(()=>{if(!controller.signal.aborted)setUnavailable(true);});
    return ()=>controller.abort();
  },[attempt]);
  return <section aria-label="Estado das integrações" className="grid gap-2 text-sm">
    <h3 className="font-semibold">Estado das integrações</h3>
    <p>Este painel lê a configuração e os registros do AION. Não testa provedores nem confirma disponibilidade externa.</p>
    {unavailable&&<p role="status">Não consegui carregar o estado atual das integrações.</p>}
    {!unavailable&&!snapshot&&<p role="status">Carregando estado das integrações…</p>}
    {snapshot&&<>
      <p>Consulta local: {new Date(snapshot.snapshotAt).toLocaleString()}. Novos disparos: {snapshot.dispatchEnabled===null?"estado não registrado":snapshot.dispatchEnabled?"habilitados pelo controle geral":"bloqueados pelo controle geral"}.</p>
      <ul className="list-disc pl-5">
        {snapshot.google.map(row=><li key={row.service}><strong>{labels[row.service]??row.service}</strong>: {row.configured?"Configuração local encontrada":"Não configurado para este app"} · {consent[row.consent]??"Consentimento não verificado"}</li>)}
        {snapshot.providers.map(row=><li key={row.id}><strong>{labels[row.id]??row.id}</strong>: {row.blocked?(integrationBlockReasons[row.blocked]??"Confira a configuração: "+row.blocked):row.configured?"Configurado; não testado nesta consulta":"Não configurado ou desativado"}{row.id==="runner"&&row.assisted&&" · Plano assistido disponível em Missões. O plano não inicia uma execução."}{typeof row.pending==="number"&&row.pending>0?` · ${row.pending} operação(ões) sem conciliação final`:""}</li>)}
      </ul>
      {snapshot.workspacePending>0&&<p>Google Workspace e Drive: {snapshot.workspacePending} operação(ões) sem conciliação final. Confira os recibos abaixo antes de repetir uma escrita.</p>}
    </>}
    <button type="button" className="w-fit underline" onClick={()=>{setSnapshot(undefined);setUnavailable(false);setAttempt(n=>n+1);}}>Atualizar estado local</button>
  </section>;
}
