import { useEffect, useRef, useState } from "react";

type State={state:"NEW"|"QUEUED"|"READY"|"FAILED"|"DISABLED";id?:string;checkpoints?:number};
export function ChatExport({message,csrfToken,automatic=false,readOnly=false}:{readOnly?:boolean;automatic?:boolean|undefined;message:string;csrfToken:string}){
  const [open,setOpen]=useState(automatic),[format,setFormat]=useState(automatic?"pdf":"docx");
  const [data,setData]=useState<State>(),[busy,setBusy]=useState(false),[error,setError]=useState(false);
  const submitting=useRef(false);
  const path="/api/v1/artifacts/chat/"+message+"/"+format;
  useEffect(()=>{
    if(!open||busy)return;
    const controller=new AbortController();
    let timer:number|undefined;
    async function refresh(){
      try{
        const response=await fetch(path,{cache:"no-store",signal:controller.signal});
        if(!response.ok)throw Error();
        const {data}=await response.json() as {data:State};
        if(controller.signal.aborted)return;
        setData(data);setError(false);
        if(data.state==="QUEUED")timer=window.setTimeout(()=>void refresh(),10000);
      }catch{if(!controller.signal.aborted){setError(true);timer=window.setTimeout(()=>void refresh(),30000);}}
    }
    void refresh();
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[open,path,busy]);
  async function enqueue(){
    if(submitting.current||data?.state!=="NEW")return;
    submitting.current=true;
    setBusy(true);setError(false);setData(undefined);
    try{
      const response=await fetch(path,{method:"POST",headers:{"x-csrf-token":csrfToken}});
      if(!response.ok)throw Error();
      const {data}=await response.json() as {data:State};
      setData(data);
      if(data.state==="DISABLED")setError(true);
    }catch{setError(true);}finally{submitting.current=false;setBusy(false);}
  }
  return <div className="my-2 text-sm">
    <button type="button" className="text-sky-300" aria-expanded={open} onClick={()=>setOpen(!open)}>{automatic?"Missão PDF":"Exportar resposta"}</button>
    {open&&<div className="mt-2 flex flex-wrap items-center gap-3">
      {!readOnly&&<select aria-label="Formato do arquivo" disabled={busy} value={format} className="rounded bg-slate-800 p-2"
        onChange={e=>{setData(undefined);setError(false);setFormat(e.target.value);}}>
        <option value="docx">Word</option><option value="pdf">PDF</option><option value="json">JSON</option>
        <option value="xlsx">Planilha</option><option value="csv">CSV</option><option value="pptx">Apresentação</option><option value="zip">ZIP</option>
      </select>}
      {!readOnly&&data?.state==="NEW"&&<button disabled={busy} type="button" className="text-sky-300" onClick={()=>void enqueue()}>Preparar arquivo</button>}
      {data?.state==="READY"&&data.id&&<a className="underline" href={"/api/v1/artifacts/"+encodeURIComponent(data.id)+"/download"}>Baixar {format.toUpperCase()}</a>}
      <span role="status">{error||data?.state==="DISABLED"?"Exportação indisponível.":busy?"Enviando…":data?.state==="QUEUED"?
        (data.checkpoints?"Produzindo o arquivo · "+data.checkpoints+" etapas salvas. ":"Na fila. ")+"Você pode fechar o app e voltar aqui depois.":data?.state==="FAILED"?"Não foi possível gerar o arquivo. Tente outro formato.":automatic&&data?.state==="NEW"?"A produção automática não começou.":""}</span>
    </div>}
  </div>;
}
