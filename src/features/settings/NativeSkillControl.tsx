import {useEffect,useRef,useState} from "react";
import {z} from "zod";

const path="/api/v1/skills/contracts",taskPath="/api/v1/skills/task-management";
const review=z.object({skillId:z.string(),handlerVersion:z.string(),sourceSha256:z.string().nullable(),
  sourceRef:z.string().nullable().optional(),permissions:z.array(z.string()),version:z.number().int().nonnegative(),approved:z.boolean()});
const item=z.object({id:z.string(),title:z.string(),group:z.string(),originStatus:z.string(),mode:z.enum(["NATIVE","WORKFLOW","REFERENCE"]),
  state:z.string(),capability:z.string().nullable(),reason:z.string(),privateRoute:z.boolean(),sourceUrl:z.string().url().nullable()});
const response=z.object({data:z.object({contracts:z.array(review),task:review,catalog:z.array(item)})});
type Data=z.infer<typeof response>["data"];
const labels:Record<string,string>={APPROVED:"Autorizada",REVIEW_REQUIRED:"Revisão necessária",UNAVAILABLE:"Indisponível",CONDITIONAL:"Fluxo existente (condicional)",NOT_IMPLEMENTED:"Somente referência"};
const inputs:Record<string,string>={
  "task-management":'{"taskId":"<ID da missão>"}',"prova-de-execucao":'{"taskId":"<ID da tarefa>"}',
  "knowledge-retrieval":'{"query":"assunto","limit":5}',"find-skills":'{"query":"pesquisa","limit":10}',
  "contrato-anti-vagueza":'{"request":"Descreva o pedido"}',"automatizador-seguro":'{"toolId":"mission.artifact"}',
  "automacao-de-monitoramento":'{"routineId":"<ID da rotina>"}',"data-analysis":'{"values":[1,2,3]}',
  "prompt-injection-defense":'{"content":"texto não confiável"}'
};
export function NativeSkillControl({csrfToken}:{csrfToken:string}){
  const [data,setData]=useState<Data>(),[query,setQuery]=useState(""),[selected,setSelected]=useState("task-management"),[page,setPage]=useState(0);
  const [notice,setNotice]=useState(""),[busy,setBusy]=useState(false),[reviewed,setReviewed]=useState(false),[result,setResult]=useState<unknown>();
  const input=useRef<HTMLTextAreaElement>(null),flight=useRef(false);
  async function load(signal?:AbortSignal){
    const r=await fetch(path,{cache:"no-store",credentials:"same-origin",redirect:"error",signal:signal?AbortSignal.any([signal,AbortSignal.timeout(15000)]):AbortSignal.timeout(15000)});
    if(!r.ok)throw Error("SKILLS_UNAVAILABLE");
    const next=response.parse(await r.json()).data;if(!signal?.aborted)setData(next);
  }
  useEffect(()=>{const abort=new AbortController();void load(abort.signal).catch(()=>{if(!abort.signal.aborted)setNotice("Catálogo indisponível. Tente atualizar.");});return()=>abort.abort();},[csrfToken]);
  const catalog=data?.catalog??[],filtered=catalog.filter(x=>(x.title+" "+x.id+" "+x.state).toLowerCase().includes(query.toLowerCase()));
  const current=catalog.find(x=>x.id===selected),native=data&&(selected==="task-management"?data.task:data.contracts.find(x=>x.skillId===selected));
  const route=selected==="task-management"?taskPath:selected==="prompt-injection-defense"?path+"/private-input-check":path;
  async function change(action:"APPROVE"|"REVOKE"|"EXECUTE"){
    if(!native||flight.current||selected==="guardiao-de-segredo"||action==="APPROVE"&&(!reviewed||!native.sourceSha256))return;
    flight.current=true;setBusy(true);setNotice("");setResult(undefined);
    try{
      let body:Record<string,unknown>={action,expectedVersion:native.version,...(selected==="task-management"?{}:{skillId:selected})};
      if(action==="APPROVE")body={...body,reviewed:true,sourceSha256:native.sourceSha256,handlerVersion:native.handlerVersion,
        ...(selected==="task-management"?{}:{sourceRef:native.sourceRef})};
      if(action==="EXECUTE"){
        const raw=input.current?.value??"{}";if(input.current)input.current.value="";
        const args:unknown=JSON.parse(raw);
        body=selected==="task-management"?{action:"READ_STATUS",expectedVersion:native.version,requestId:crypto.randomUUID(),
          taskId:z.object({taskId:z.string().uuid()}).strict().parse(args).taskId}:{...body,requestId:crypto.randomUUID(),input:args};
      }
      const r=await fetch(route,{method:"POST",cache:"no-store",credentials:"same-origin",redirect:"error",signal:AbortSignal.timeout(15000),
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify(body)});
      const value=await r.json() as {data?:unknown;error?:{code?:string}};
      if(!r.ok)throw Error(value.error?.code??"UNAVAILABLE");
      if(action==="EXECUTE")setResult(value.data);
      else{setReviewed(false);await load();}
      setNotice(action==="EXECUTE"?"Resultado confirmado.":action==="APPROVE"?"Versão autorizada.":"Aprovação revogada.");
    }catch(e){setNotice(e instanceof Error&&e.message==="REAUTH_REQUIRED"?"Confirme sua conta antes de continuar.":"Não foi possível confirmar. Revise a entrada ou atualize o catálogo.");}
    finally{flight.current=false;setBusy(false);}
  }
  return <section aria-label="Catálogo de skills" className="mt-4 rounded border border-slate-600 p-3 space-y-2">
    <h3 className="font-medium">Skills do AION</h3>
    {data&&<p>{catalog.length} registradas · {catalog.filter(x=>x.mode==="NATIVE").length} adaptadores nativos · {catalog.filter(x=>x.state==="APPROVED").length} autorizadas.</p>}
    <label>Buscar skill <input className="w-full rounded border bg-slate-900 p-2" value={query} onChange={e=>{setQuery(e.target.value);setPage(0);}}/></label>
    <ul className="space-y-1">{filtered.slice(page*10,page*10+10).map(x=><li key={x.id}><button type="button" disabled={busy} className="w-full text-left rounded border border-slate-600 p-2" onClick={()=>{setSelected(x.id);setReviewed(false);setResult(undefined);setNotice("");if(input.current)input.current.value="";}}>
      {x.title} · {labels[x.state]??x.state}</button></li>)}</ul>
    {page>0&&<button type="button" onClick={()=>setPage(n=>n-1)}>Anterior</button>}
    {(page+1)*10<filtered.length&&<button className="ml-3" type="button" onClick={()=>setPage(n=>n+1)}>Próxima</button>}
    {current&&<div className="border-t border-slate-600 pt-2 space-y-2">
      <h4 className="font-medium">{current.title}</h4><p>{current.reason}</p>
      {current.sourceUrl&&<a href={current.sourceUrl} target="_blank" rel="noopener noreferrer">Consultar origem fixada</a>}
      {current.mode==="WORKFLOW"&&<p>Ferramenta existente: {current.capability}. Use o fluxo normal do chat ou missão; esta skill não concede acesso extra.</p>}
      {native&&current.state!=="UNAVAILABLE"&&selected!=="guardiao-de-segredo"&&<>
        <p>Permissões: {native.permissions.join(", ")}. Versão {native.version}.</p>
        {!native.approved&&native.sourceSha256&&<>
          <p className="break-all text-xs">Adaptador: {native.handlerVersion}. SHA da origem: {native.sourceSha256}</p>
          <label><input type="checkbox" checked={reviewed} onChange={e=>setReviewed(e.target.checked)}/> Revisei esta versão e autorizo seu uso no escopo indicado.</label>
          <button type="button" disabled={busy||!reviewed} onClick={()=>void change("APPROVE")}>Autorizar</button>
        </>}
        {native.approved&&<>
          <button type="button" disabled={busy} onClick={()=>void change("REVOKE")}>Revogar</button>
          <label className="block">Entrada JSON <textarea key={selected} ref={input} className="block w-full rounded border bg-slate-900 p-2" rows={3}
            defaultValue={inputs[selected]??"{}"} maxLength={3500} autoComplete="off" spellCheck={false}/></label>
          <button type="button" disabled={busy} onClick={()=>void change("EXECUTE")}>Executar adaptador</button>
        </>}
      </>}
      {selected==="guardiao-de-segredo"&&<p>Use o painel Guardião de Segredos abaixo; nenhuma entrada passa pelo chat ou pelo catálogo geral.</p>}
    </div>}
    {result!==undefined&&<pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(result,null,2)}</pre>}
    {notice&&<p role="status">{notice}</p>}
    <button type="button" disabled={busy} onClick={()=>void load().catch(()=>setNotice("Não foi possível atualizar."))}>Atualizar catálogo</button>
  </section>;
}
