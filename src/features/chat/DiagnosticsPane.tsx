import {useEffect,useState} from "react";
import {z} from "zod";

const health=z.object({data:z.object({status:z.literal("ok")})});
const missions=z.object({data:z.object({items:z.array(z.object({id:z.string().uuid(),status:z.string().max(64)})).max(500)})});
const labels:Readonly<Record<string,string>>={
  QUEUED:"Na fila",RUNNING:"Em execução",WAITING_INPUT:"Aguardando sua resposta",
  WAITING_APPROVAL:"Aguardando aprovação",WAITING_BUDGET:"Aguardando orçamento",
  WAITING_EXTERNAL:"Aguardando serviço externo",RECONCILING:"Conferindo resultado anterior",
  RETRY_SCHEDULED:"Nova tentativa agendada",BLOCKED:"Bloqueada",PAUSED:"Pausada",
  COMPLETED:"Concluída",PARTIAL:"Resultado parcial",FAILED:"Falhou",CANCELLED:"Cancelada"
};
const chat=z.object({data:z.object({
  database:z.literal("REACHABLE"),admission:z.string().max(64),diagnostic:z.string().max(64).nullable(),
  executionMode:z.enum(["FULL","OWNER_PILOT","DISABLED"]),runtimeEvidence:z.literal("NOT_PROBED"),
  chatQueue:z.object({queued:z.boolean(),running:z.boolean(),review:z.boolean(),budget:z.boolean(),
    expiredLease:z.boolean().optional(),confirmedReply:z.boolean().optional(),staleWake:z.boolean().optional()})
})});
const admissionLabels:Record<string,string>={READY:"Disponível para aceitar mensagens",DISPATCH_PAUSED:"Execução pausada",CHAT_RUNTIME_PENDING:"Configuração pendente",CHAT_NOT_HOMOLOGATED:"Envio ainda não liberado"};
type Snapshot={service:boolean;chat:z.infer<typeof chat>["data"]|null;missions:z.infer<typeof missions>["data"]["items"]|null;checkedAt:Date};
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
    void Promise.allSettled([
      inspect("/api/v1/health",controller.signal).then(value=>health.parse(value)),
      inspect("/api/v1/missions",controller.signal).then(value=>missions.parse(value)),
      inspect("/api/v1/chat/diagnostics",controller.signal).then(value=>chat.parse(value)),
    ]).then(([service,tasks,chatStatus])=>{
      if(!controller.signal.aborted)setSnapshot({service:service.status==="fulfilled",
        missions:tasks.status==="fulfilled"?tasks.value.data.items:null,
        chat:chatStatus.status==="fulfilled"?chatStatus.value.data:null,checkedAt:new Date()});
    });
    return ()=>controller.abort();
  },[open,online,attempt]);
  return <details className="grid gap-2" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>Diagnóstico de conexão e missões</summary>
    {open&&<>
      <p>Sessão carregada. O diagnóstico é somente leitura e não repete mensagens nem missões.</p>
      {!online?<p role="status">O navegador está offline. Nenhum estado atual foi confirmado.</p>:
        !snapshot?<p role="status">Consultando o serviço e as missões…</p>:
        <>
          <p role="status">{snapshot.service?"O serviço HTTP respondeu. Isso não comprova execução de fila ou do modelo.":
            "Não consegui confirmar resposta do serviço HTTP."} Conferido às {snapshot.checkedAt.toLocaleTimeString("pt-BR")}.</p>
          {snapshot.chat?<section aria-label="Fila de chat">
            <p>{admissionLabels[snapshot.chat.admission]??snapshot.chat.admission}. Banco acessível. {snapshot.chat.diagnostic?"Motivo: "+snapshot.chat.diagnostic:""}</p>
            <p>Modo: {{FULL:"completo",OWNER_PILOT:"piloto do proprietário",DISABLED:"desativado"}[snapshot.chat.executionMode]}. O modelo não foi sondado.</p>
            <ul><li>Mensagens na fila: {snapshot.chat.chatQueue.queued?"sim":"não"}</li>
              <li>Em execução: {snapshot.chat.chatQueue.running?"sim":"não"}</li>
              <li>Em conciliação: {snapshot.chat.chatQueue.review?"sim":"não"}</li>
              <li>Aguardando orçamento: {snapshot.chat.chatQueue.budget?"sim":"não"}</li>
              {snapshot.chat.chatQueue.expiredLease&&<li>Há execução com prazo de processamento vencido.</li>}
              {snapshot.chat.chatQueue.staleWake&&<li>Há mensagem na fila aguardando recuperação.</li>}
              {snapshot.chat.chatQueue.confirmedReply&&<li>Existe pelo menos uma resposta concluída no histórico.</li>}
            </ul>
          </section>:<p>O diagnóstico privado do chat não está disponível.</p>}
          {snapshot.missions===null?<p>Não consegui consultar o estado das missões.</p>:
            !snapshot.missions.length?<p>A consulta não devolveu missões.</p>:
            <ul aria-label="Estados retornados pelo servidor">{snapshot.missions.slice(0,5).map(mission=>
              <li key={mission.id}>Missão {mission.id.slice(0,6)}: <strong>{labels[mission.status]??"Estado ainda não reconhecido pelo app"}</strong></li>
            )}</ul>}
          <button type="button" onClick={()=>setAttempt(n=>n+1)}>Conferir novamente</button>
          <button type="button" onClick={goMissions}>Abrir missões</button>
        </>}
    </>}
  </details>;
}
