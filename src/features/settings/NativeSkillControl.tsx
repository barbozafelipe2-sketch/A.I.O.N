import {useEffect,useRef,useState} from "react";
import {z} from "zod";

const path="/api/v1/skills/task-management";
const safeStatus=z.object({data:z.object({
  skillId:z.literal("task-management"),handlerVersion:z.literal("aion.native.task-status.v1"),
  sourceSha256:z.string().regex(/^[a-f0-9]{64}$/).nullable(),permissions:z.array(z.string()).max(16),
  version:z.number().int().nonnegative(),approved:z.boolean(),
  recentUse:z.object({limit:z.literal(50),runs:z.number().int().nonnegative(),withResult:z.number().int().nonnegative()})
})});
const changed=z.object({data:z.object({version:z.number().int().positive(),approved:z.literal(false)})});
type Status=z.infer<typeof safeStatus>["data"];
export function NativeSkillControl({csrfToken}:{csrfToken:string}){
  const [status,setStatus]=useState<Status>(),[notice,setNotice]=useState(""),[reload,refresh]=useState(0),[busy,setBusy]=useState(false);
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>{
    const c=new AbortController();
    setStatus(undefined);
    void fetch(path,{cache:"no-store",credentials:"same-origin",redirect:"error",signal:c.signal}).then(async r=>{
      if(r.ok){const result=safeStatus.parse(await r.json()).data;if(!c.signal.aborted)setStatus(result);}
    }).catch(()=>{});
    return ()=>c.abort();
  },[reload,csrfToken]);
  useEffect(()=>()=>flight.current?.abort(),[csrfToken]);
  async function revoke(){
    if(!status?.approved||flight.current||!window.confirm("Revogar esta versão nativa de Gestão de tarefas?"))return;
    const c=new AbortController();flight.current=c;setBusy(true);setNotice("");
    try{
      const r=await fetch(path,{method:"POST",cache:"no-store",credentials:"same-origin",redirect:"error",signal:c.signal,
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify({action:"REVOKE",expectedVersion:status.version})});
      const body:unknown=await r.json().catch(()=>null);
      if(c.signal.aborted)return;
      if(r.ok){
        changed.parse(body);
        setNotice("Aprovação revogada.");
      }else{
        const code=z.object({error:z.object({code:z.string()})}).safeParse(body).data?.error.code;
        setNotice(code==="REAUTH_REQUIRED"?"Confirme sua conta antes de revogar.":"A revogação não foi confirmada; confira a versão atual.");
      }
      refresh(x=>x+1);
    }catch{if(!c.signal.aborted)setNotice("Não consegui confirmar a revogação.");}
    finally{if(flight.current===c){flight.current=null;setBusy(false);}}
  }
  if(!status&&!notice)return null;
  return <section aria-label="Skill nativa de tarefas" className="mt-4 rounded border border-slate-600 p-3">
    <h3 className="font-medium">Gestão de tarefas · skill nativa</h3>
    {status&&<>
      <p>{status.approved?"Aprovação ativa":"Sem aprovação ativa"} · revisão {status.version}</p>
      <p>Adaptador: {status.handlerVersion}.</p>
      {status.sourceSha256&&<p className="break-all text-xs">SHA-256 da origem: {status.sourceSha256}</p>}
      <p>{status.recentUse.withResult} de {status.recentUse.runs} usos recentes retornaram dados no escopo permitido.</p>
      {status.approved&&<button type="button" disabled={busy} onClick={()=>void revoke()}>Revogar esta versão</button>}
    </>}
    {notice&&<p role="status">{notice}</p>}
  </section>;
}
