import {integrationBlockReasons} from "./integration-block-reasons.js";
import {useEffect,useState} from "react";
import {z} from "zod";
import {diagnosticDeadline} from "./diagnostic-deadline.js";

const health=z.object({data:z.object({status:z.literal("ok")})});
const missions=z.object({data:z.object({items:z.array(z.object({id:z.string().uuid(),status:z.string().max(64)})).max(500)})});
const integrations=z.object({data:z.object({providers:z.array(z.object({id:z.string(),configured:z.boolean(),blocked:z.string().nullable().optional()})),google:z.array(z.object({service:z.string(),configured:z.boolean(),consent:z.unknown()}))})});
const integrationNames:Record<string,string>={chatSearch:"Busca no chat",runner:"Runner",narration:"Voz da ElevenLabs",image:"Imagens",missionQueue:"Fila de missões",github:"GitHub"};

const labels:Readonly<Record<string,string>>={
  QUEUED:"Na fila",RUNNING:"Em execução",WAITING_INPUT:"Aguardando sua resposta",
  WAITING_APPROVAL:"Aguardando aprovação",WAITING_BUDGET:"Aguardando orçamento",
  WAITING_EXTERNAL:"Aguardando serviço externo",RECONCILING:"Conferindo resultado anterior",
  RETRY_SCHEDULED:"Nova tentativa agendada",BLOCKED:"Bloqueada",PAUSED:"Pausada",
  COMPLETED:"Concluída",PARTIAL:"Resultado parcial",FAILED:"Falhou",CANCELLED:"Cancelada"
};
const observation=z.object({observedAt:z.string(),reason:z.string().nullable(),executionLatencyMs:z.number().nullable(),recordedChargeMicrousd:z.number().nullable()});
const capability=z.object({id:z.enum(["chat.runtime","web.search","google.read","code.runner"]),state:z.string(),reason:z.string(),
  runtimeEvidence:z.enum(["NOT_PROBED","PERSISTED_HISTORY"]),lastSuccess:observation.nullable(),lastFailure:observation.nullable(),
  configuredModelId:z.string().nullable(),deployCommit:z.string().nullable()});
const capabilityNames={"chat.runtime":"Chat","web.search":"Pesquisa web","google.read":"Google Workspace","code.runner":"Runner"};
const capabilityStates:Record<string,string>={NOT_CONFIGURED:"Não configurado",CONFIGURED:"Configurado",AUTHORIZED:"Autorizado",CONNECTED:"Conectado",OPERATIONAL:"Operacional",DEGRADED:"Degradado",BLOCKED:"Bloqueado"};
const chat=z.object({data:z.object({
  database:z.literal("REACHABLE"),admission:z.string().max(64),diagnostic:z.string().max(64).nullable(),
  executionMode:z.enum(["FULL","OWNER_PILOT","DISABLED"]),runtimeEvidence:z.literal("NOT_PROBED"),
  capabilities:z.array(capability).optional(),
  chatQueue:z.object({queued:z.boolean(),running:z.boolean(),review:z.boolean(),budget:z.boolean(),
    expiredLease:z.boolean().optional(),confirmedReply:z.boolean().optional(),staleWake:z.boolean().optional()})
})});
const admissionLabels:Record<string,string>={READY:"Disponível para aceitar mensagens",DISPATCH_PAUSED:"Execução pausada",CHAT_RUNTIME_PENDING:"Configuração pendente",CHAT_NOT_HOMOLOGATED:"Envio ainda não liberado"};
type Probe<T>={value:T|null;checkedAt:Date};
type Snapshot={services?:Probe<z.infer<typeof integrations>["data"]>;service?:Probe<true>;chat?:Probe<z.infer<typeof chat>["data"]>;missions?:Probe<z.infer<typeof missions>["data"]["items"]>};
async function inspect(path:string,signal:AbortSignal){
  const result=await fetch(path,{method:"GET",cache:"no-store",credentials:"same-origin",redirect:"error",signal});
  if(!result.ok)throw new Error("DIAGNOSTIC_UNAVAILABLE");
  return result.json() as Promise<unknown>;
}
export function DiagnosticsPane({online,goMissions}:{online:boolean;goMissions:()=>void}){
  const [open,setOpen]=useState(false),[attempt,setAttempt]=useState(0),[snapshot,setSnapshot]=useState<Snapshot|null>(null);
  useEffect(()=>{
    if(!open||!online)return;
    const controller=new AbortController();
    setSnapshot(null);
    function check<K extends keyof Snapshot>(key:K,path:string,decode:(value:unknown)=>NonNullable<Snapshot[K]>["value"]){
      const save=(value:NonNullable<Snapshot[K]>["value"])=>{
        if(!controller.signal.aborted)setSnapshot(current=>({...current,[key]:{value,checkedAt:new Date()}}));
      };
      void diagnosticDeadline(signal=>inspect(path,signal).then(decode),controller.signal)
        .then(save,()=>save(null));
    }
    check("service","/api/v1/health",value=>{health.parse(value);return true;});
    check("missions","/api/v1/missions",value=>missions.parse(value).data.items);
    check("chat","/api/v1/chat/diagnostics",value=>chat.parse(value).data);
    check("services","/api/v1/integrations/status",value=>integrations.parse(value).data);
    return ()=>controller.abort();
  },[open,online,attempt]);
  const chatReport=snapshot?.chat?.value, missionItems=snapshot?.missions?.value;
  return <details className="grid gap-2" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>Diagnóstico de conexão e missões</summary>
    {open&&<>
      <p>Sessão carregada. O diagnóstico é somente leitura e não repete mensagens nem missões.</p>
      {!online?<p role="status">O navegador está offline. Nenhum estado atual foi confirmado.</p>:
        !snapshot?<p role="status">Consultando o serviço e as missões…</p>:
        <>
          <p role="status">{snapshot.service?.value?"O serviço HTTP respondeu. Isso não comprova execução de fila ou do modelo.":
            snapshot.service?"Não consegui confirmar resposta do serviço HTTP.":"Consultando o serviço HTTP…"} {snapshot.service&&"Conferido às "+snapshot.service.checkedAt.toLocaleTimeString("pt-BR")+"."}</p>
          {chatReport?<section aria-label="Fila de chat">
            <p>{admissionLabels[chatReport.admission]??chatReport.admission}. Banco acessível. {chatReport.diagnostic?"Motivo: "+chatReport.diagnostic:""}</p>
            <p>Modo: {{FULL:"completo",OWNER_PILOT:"piloto do proprietário",DISABLED:"desativado"}[chatReport.executionMode]}. O modelo não foi sondado.</p>
            <ul><li>Mensagens na fila: {chatReport.chatQueue.queued?"sim":"não"}</li>
              <li>Em execução: {chatReport.chatQueue.running?"sim":"não"}</li>
              <li>Em conciliação: {chatReport.chatQueue.review?"sim":"não"}</li>
              <li>Aguardando orçamento: {chatReport.chatQueue.budget?"sim":"não"}</li>
              {chatReport.chatQueue.expiredLease&&<li>Há execução com prazo de processamento vencido.</li>}
              {chatReport.chatQueue.staleWake&&<li>Há mensagem na fila aguardando recuperação.</li>}
              {chatReport.chatQueue.confirmedReply&&<li>Existe pelo menos uma resposta concluída no histórico.</li>}
            </ul>
            {chatReport.capabilities?.length?<details><summary>Disponibilidade das capacidades</summary>
              <ul>{chatReport.capabilities.map(item=><li key={item.id}>
                <strong>{capabilityNames[item.id]}: {capabilityStates[item.state]??item.state}</strong>
                <p>{item.reason}</p>
                <p>{item.runtimeEvidence==="PERSISTED_HISTORY"?"Histórico registrado, não uma sondagem atual.":"Sem evidência nesta consulta."}</p>
                {item.lastSuccess&&<p>Último sucesso: {new Date(item.lastSuccess.observedAt).toLocaleString("pt-BR")}.
                  {item.lastSuccess.executionLatencyMs!==null?" Duração: "+item.lastSuccess.executionLatencyMs+" ms.":""}
                  {item.lastSuccess.recordedChargeMicrousd!==null?" Cobrança registrada: US$ "+(item.lastSuccess.recordedChargeMicrousd/1_000_000).toFixed(6)+".":""}</p>}
                {item.lastFailure&&<p>Último impedimento: {new Date(item.lastFailure.observedAt).toLocaleString("pt-BR")}{item.lastFailure.reason?" — "+item.lastFailure.reason:""}.</p>}
                {item.configuredModelId&&<p>Modelo-base: {item.configuredModelId}</p>}
                {item.deployCommit&&<p>Commit do deploy: {item.deployCommit.slice(0,12)}</p>}
              </li>)}</ul></details>:null}
          </section>:<p>{snapshot.chat?"O diagnóstico privado do chat não está disponível.":"Consultando a fila de chat…"}</p>}
          {snapshot.services?.value?<section aria-label="Integrações do AION">
            <h3>Ferramentas e integrações</h3>
            <p>Configuração da conta. Nenhuma ferramenta foi executada nesta checagem.</p>
            <ul>{snapshot.services.value.providers.filter(row=>integrationNames[row.id]).map(row=><li key={row.id}>
              <strong>{integrationNames[row.id]}: {row.configured?"configurado, não testado":"indisponível"}</strong>
              {row.blocked&&<p>{integrationBlockReasons[row.blocked]??row.blocked}</p>}
            </li>)}</ul>
            <p>Google: {snapshot.services.value.google.filter(row=>row.configured).length} serviço(s) configurado(s); cada operação exige o acesso correto da conta.</p>
          </section>:snapshot.services?<p>Não consegui verificar a configuração das ferramentas.</p>:<p>Consultando a configuração das ferramentas…</p>}
          {!snapshot.missions?<p>Consultando o estado das missões…</p>:
            !missionItems?<p>Não consegui consultar o estado das missões.</p>:
            !missionItems.length?<p>A consulta não devolveu missões.</p>:
            <ul aria-label="Estados retornados pelo servidor">{missionItems.slice(0,5).map(mission=>
              <li key={mission.id}>Missão {mission.id.slice(0,6)}: <strong>{labels[mission.status]??"Estado ainda não reconhecido pelo app"}</strong></li>
            )}</ul>}
          <button type="button" onClick={()=>setAttempt(n=>n+1)}>Conferir novamente</button>
          <button type="button" onClick={goMissions}>Abrir missões</button>
        </>}
    </>}
  </details>;
}
