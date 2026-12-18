import {useEffect,useRef,useState} from "react";
import {z} from "zod";

const item=z.object({id:z.string().uuid(),status:z.enum(["ACTIVE","CANDIDATE"]),version:z.number().int(),
  content:z.string(),sensitivity:z.string()});
const response=z.object({data:z.object({items:z.array(item)})});
type Item=z.infer<typeof item>;
const path="/api/v1/memory";
const button="min-h-11 px-3 text-sky-300 underline disabled:opacity-50";
export function PersonalMemoryPanel({csrfToken}:{csrfToken:string}){
  const [rows,setRows]=useState<Item[]>([]),[notice,say]=useState(""),[busy,setBusy]=useState(true);
  const [query,filter]=useState(""),[edit,setEdit]=useState<{id:string;text:string}>();
  const [tick,reload]=useState(0),flight=useRef(false);
  useEffect(()=>{
    const c=new AbortController();
    setBusy(true);setRows([]);setEdit(undefined);
    void fetch(path,{cache:"no-store",signal:c.signal}).then(async r=>{
      if(!r.ok)throw Error(String(r.status));
      const parsed=response.parse(await r.json());
      if(!c.signal.aborted)setRows(parsed.data.items);
    }).catch(e=>{if(!c.signal.aborted)say(e.message==="404"?"Memória pessoal desativada.":e.message==="401"?"Entre novamente para ver as memórias.":"Não foi possível consultar as memórias.");})
      .finally(()=>{if(!c.signal.aborted)setBusy(false);});
    return ()=>c.abort();
  },[tick]);
  async function change(row:Item,action:"confirm"|"forget"|"correct"){
    if(flight.current||busy)return;
    if(action==="forget"&&!window.confirm("Esquecer esta memória e impedir seu uso futuro?"))return;
    if(action==="correct"&&(edit?.id!==row.id||!edit.text.trim()))return;
    flight.current=true;setBusy(true);say("");
    try{
      const r=await fetch(path+"/"+action,{method:"POST",cache:"no-store",
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify({memoryId:row.id,expectedVersion:row.version,...(action==="correct"?{content:edit?.text.trim()}:{})})});
      if(!r.ok)throw Error(String(r.status));
      say(action==="forget"?"Memória esquecida.":action==="confirm"?"Memória confirmada.":"Correção salva.");
    }catch(e){
      say(e instanceof Error&&e.message==="409"?"A memória mudou. Confira a versão atual.":"Alteração não confirmada. Confira o estado antes de repetir.");
    }finally{flight.current=false;setRows([]);reload(n=>n+1);}
  }
  const visible=rows.filter(r=>r.sensitivity==="NORMAL"?r.content.toLowerCase().includes(query.trim().toLowerCase()):!query.trim());
  return <section aria-label="Memória pessoal" className="space-y-3 p-3">
    <h2 className="font-semibold">Memória pessoal</h2>
    <p>Até 50 registros recentes. Propostas precisam da sua confirmação.</p>
    <input className="w-full rounded bg-slate-900 p-3" type="search" aria-label="Filtrar memórias comuns" placeholder="Filtrar memórias comuns" value={query} onChange={e=>filter(e.target.value)}/>
    <button className={button} disabled={busy} onClick={()=>{say("");reload(n=>n+1);}}>Atualizar memórias</button>
    <p role="status">{busy?"Consultando…":notice||(!visible.length?"Nenhuma memória para mostrar.":"")}</p>
    {visible.map(row=><fieldset disabled={busy} key={row.id+":"+row.version} className="rounded-xl border border-slate-600 p-3">
      <legend>{row.status==="ACTIVE"?"Confirmada":"Proposta"} · versão {row.version}</legend>
      {row.sensitivity==="NORMAL"?<p className="whitespace-pre-wrap break-words">{row.content}</p>:
        <details><summary>Mostrar conteúdo sensível</summary><p className="break-words">{row.content}</p></details>}
      {edit?.id===row.id?<><textarea aria-label="Corrigir memória" className="w-full bg-slate-900 p-3" maxLength={4000} value={edit.text} onChange={e=>setEdit({id:row.id,text:e.target.value})}/>
        <button disabled={!edit.text.trim()} className={button} onClick={()=>void change(row,"correct")}>Salvar correção</button>
        <button className={button} onClick={()=>setEdit(undefined)}>Cancelar</button></>:
        row.status==="ACTIVE"?<button className={button} onClick={()=>setEdit({id:row.id,text:row.content})}>Corrigir</button>:
        <button className={button} onClick={()=>void change(row,"confirm")}>Confirmar</button>}
      <button className={button} onClick={()=>void change(row,"forget")}>Esquecer</button>
    </fieldset>)}
  </section>;
}
