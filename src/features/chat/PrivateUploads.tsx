import {useEffect,useRef,useState} from "react";

type Upload={uploadId:string;artifactId:string;status:string;expectedBytes:number;partBytes:number;partCount:number;reason?:string|null;
  purpose?:"CHAT_TEXT"|"ATTACHMENT";confirmed?:{partNo:number;bytes:number;sha256:string}[];expired?:boolean};
async function call<T>(path:string,csrfToken:string,init?:RequestInit):Promise<T>{
  const res=await fetch(path,{...init,credentials:"same-origin",cache:"no-store",
    headers:{"x-csrf-token":csrfToken,...init?.headers}});
  const body=await res.json() as {data?:T;error?:{code?:string}};
  if(!res.ok||body.data===undefined)throw Error(body.error?.code??"UPLOAD_UNAVAILABLE");
  return body.data;
}
const sha=async(data:ArrayBuffer)=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",data)),n=>n.toString(16).padStart(2,"0")).join("");
export function PrivateUploads({userId,csrfToken,onSend,onUploadBusy}:{userId:string;csrfToken:string;onSend?:(artifactId:string)=>Promise<void>;onUploadBusy?:(busy:boolean)=>void}){
  const key="aion.upload."+userId;
  const [id,setId]=useState(()=>{try{return sessionStorage.getItem(key)??"";}catch{return "";}});
  const [file,setFile]=useState<File|null>(null);
  const [purpose,setPurpose]=useState<"CHAT_TEXT"|"ATTACHMENT">("CHAT_TEXT");
  const [busy,setBusy]=useState(false),[status,setStatus]=useState(""),[progress,setProgress]=useState("");
  const [ready,setReady]=useState<Upload|null>(null);
  const running=useRef(false);
  const [selected,setSelected]=useState<{id:string;name:string}[]>([]);
  const [question,setQuestion]=useState("");
  const [textReady,setTextReady]=useState(false);
  const request=useRef<{key:string;id:string}|null>(null);
  async function submitComparison(){
    if(!onSend||!selected.length||!question.trim()||running.current)return;
    running.current=true;setBusy(true);setStatus("");
    try{
      const payload={text:question,attachmentIds:selected.map(x=>x.id)};
      const key=JSON.stringify(payload);
      if(request.current?.key!==key)request.current={key,id:crypto.randomUUID()};
      await call("/api/v1/chat/messages",csrfToken,{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({...payload,clientMessageId:request.current.id})});
      request.current=null;setQuestion("");setSelected([]);setStatus("Pedido aceito. Acompanhe a resposta no chat.");
    }catch(error){
      const code=error instanceof Error?error.message:"";
      setStatus(code==="CHAT_REFERENCE_TOO_LARGE"?"Os textos ultrapassam o limite combinado. Use arquivos menores.":code==="CHAT_REFERENCE_NOT_FOUND"||code==="CHAT_REFERENCE_CHANGED"?"Um texto foi removido ou mudou. Selecione a versão atual.":"Envio não confirmado. Tente novamente sem mudar os textos ou a pergunta.");
    }finally{running.current=false;setBusy(false);}
  }
  function remember(value:string){setId(value);try{if(value)sessionStorage.setItem(key,value);else sessionStorage.removeItem(key);}catch{/* resumable by ID */}}
  useEffect(()=>{onUploadBusy?.(busy);return()=>onUploadBusy?.(false);},[busy,onUploadBusy]);
  function pickNative(input:HTMLInputElement,kind:"camera"|"photos"|"files"){
    const choice=input.files?.[0];
    input.value="";
    if(!choice||running.current)return;
    const nextPurpose=kind==="files"&&(/\.(txt|md)$/i.test(choice.name)||choice.type==="text/plain")?"CHAT_TEXT":"ATTACHMENT";
    const panel=input.parentElement?.querySelector<HTMLDetailsElement>("[data-uploads-advanced]");
    if(panel)panel.open=true;
    if(id.trim()&&!ready){
      setStatus("Há um upload salvo. Para retomá-lo, selecione o arquivo original nas opções avançadas; ou cancele antes de anexar outro.");
      return;
    }
    setFile(choice);setPurpose(nextPurpose);
    void upload(choice,nextPurpose,"");
  }
  async function upload(selectedFile:File|null=file,selectedPurpose=purpose,resumeId=id){
    if(!selectedFile||running.current)return;
    running.current=true;setBusy(true);setStatus("");setReady(null);
    try{
      let upload:Upload;
      if(resumeId.trim())upload=await call<Upload>("/api/v1/uploads/"+encodeURIComponent(resumeId.trim()),csrfToken);
      else{
        upload=await call<Upload>("/api/v1/uploads",csrfToken,{method:"POST",headers:{"content-type":"application/json"},
          body:JSON.stringify({displayName:selectedFile.name,mimeType:selectedPurpose==="CHAT_TEXT"?"text/plain":selectedFile.type||"application/octet-stream",expectedBytes:selectedFile.size,purpose:selectedPurpose})});
        remember(upload.uploadId);
      }
      if(upload.expectedBytes!==selectedFile.size)throw Error("Selecione o arquivo original, com o mesmo tamanho.");
      if(upload.status==="READY"){remember("");setReady(upload);setTextReady(upload.purpose==="CHAT_TEXT");setStatus("Arquivo já verificado.");return;}
      if(upload.expired||!["STAGING","VERIFYING"].includes(upload.status))throw Error(upload.reason??upload.status);
      const confirmed=new Map((upload.confirmed??[]).map(p=>[p.partNo,p]));
      for(let n=1;n<=upload.partCount;n++){
        const part=await selectedFile.slice((n-1)*upload.partBytes,n*upload.partBytes).arrayBuffer(),hash=await sha(part);
        const previous=confirmed.get(n);
        if(previous){if(previous.sha256!==hash||previous.bytes!==part.byteLength)throw Error("O arquivo selecionado diverge das partes confirmadas.");}
        else await call("/api/v1/uploads/"+upload.uploadId+"/parts/"+n,csrfToken,{method:"PUT",headers:{"content-type":"application/octet-stream","x-content-sha256":hash},body:part});
        setProgress(n+"/"+upload.partCount+" partes confirmadas");
      }
      const result=await call<Upload>("/api/v1/uploads/"+upload.uploadId+"/complete",csrfToken,{method:"POST"});
      if(result.status==="READY"){remember("");setReady(result);setTextReady(result.purpose==="CHAT_TEXT");setStatus("Arquivo verificado e armazenado.");}
      else setStatus("Arquivo indisponível: "+(result.reason??result.status));
    }catch(e){setStatus(e instanceof Error?e.message:"Upload indisponível. Preserve o ID para retomar.");}
    finally{running.current=false;setBusy(false);}
  }
  async function cancel(){
    if(!id.trim()||running.current)return;
    running.current=true;setBusy(true);
    try{await call("/api/v1/uploads/"+encodeURIComponent(id.trim()),csrfToken,{method:"DELETE"});remember("");setReady(null);setStatus("Upload cancelado. A liberação da quota depende da limpeza verificada.");}
    catch(e){setStatus(e instanceof Error?e.message:"Cancelamento não confirmado.");}
    finally{running.current=false;setBusy(false);}
  }
  return <>
    <details data-uploads-advanced className="rounded-lg border border-slate-700 p-3">
    <summary>Arquivos privados e opções de upload</summary>
    <div className="grid gap-2 mt-2">
      <p className="text-sm text-slate-400">Uploads em partes após homologação do armazenamento. Se interromper, selecione o mesmo arquivo e retome pelo ID.</p>
      <label>Tipo<select value={purpose} disabled={busy} onChange={e=>setPurpose(e.target.value==="CHAT_TEXT"?"CHAT_TEXT":"ATTACHMENT")}>
        <option value="CHAT_TEXT">Texto UTF-8</option><option value="ATTACHMENT">Anexo (quarentena até verificação)</option></select></label>
      <input aria-label="Selecionar arquivo privado" type="file" disabled={busy} accept={purpose==="CHAT_TEXT"?".txt,text/plain":undefined} onChange={e=>setFile(e.target.files?.[0]??null)}/>
      <label>ID para retomar<input className="w-full rounded border border-slate-600 bg-slate-900" value={id} disabled={busy} onChange={e=>remember(e.target.value)}/></label>
      <button type="button" disabled={busy||!file} onClick={()=>void upload()}>{busy?"Processando…":id?"Retomar upload":"Iniciar upload"}</button>
      <button type="button" disabled={busy||!id||Boolean(ready)} onClick={()=>void cancel()}>Cancelar upload incompleto</button>
      <button type="button" disabled={busy} onClick={()=>{remember("");setReady(null);setProgress("");setStatus("");}}>Novo upload</button>
      {progress&&<p aria-live="polite">{progress}</p>}{status&&<p role="status">{status}</p>}
      {file&&<p className="text-sm break-words">{file.name}</p>}
      {ready&&<a href={"/api/v1/artifacts/"+ready.artifactId+"/content"} className="text-sky-300">Baixar arquivo privado verificado</a>}
      {ready&&!textReady&&<p className="text-sm">Arquivo guardado. Ainda não é usado automaticamente como contexto do chat.</p>}
      {ready&&onSend&&textReady&&<button type="button" disabled={busy} onClick={()=>void onSend(ready.artifactId)}>Enviar texto como mensagem ao AION</button>}
      {ready&&onSend&&textReady&&<button type="button" disabled={busy||selected.length>=4||selected.some(x=>x.id===ready.artifactId)}
        onClick={()=>setSelected(s=>[...s,{id:ready.artifactId,name:file?.name??"Texto privado"}])}>Adicionar à comparação</button>}
      {selected.length>0&&<section className="grid gap-2" aria-label="Comparar textos privados">
        <p>Textos na ordem de envio. Para adicionar outro, use Novo upload. O limite combinado é de 12 KB e pode ser menor conforme o contexto do chat.</p>
        <ol>{selected.map(entry=><li key={entry.id}>{entry.name} <button type="button" disabled={busy} onClick={()=>setSelected(s=>s.filter(x=>x.id!==entry.id))}>Remover</button></li>)}</ol>
        <label>Pergunta sobre os textos<textarea className="w-full rounded border border-slate-600 bg-slate-900" value={question} maxLength={4000} disabled={busy} onChange={ev=>setQuestion(ev.target.value)}/></label>
        <button type="button" disabled={busy||!onSend||!question.trim()} onClick={()=>void submitComparison()}>Enviar com os textos selecionados</button>
      </section>}
    </div>
    </details>
    <input data-native-picker="camera" hidden type="file" accept="image/*" capture="environment" disabled={busy} onChange={e=>pickNative(e.currentTarget,"camera")}/>
    <input data-native-picker="photos" hidden type="file" accept="image/*" disabled={busy} onChange={e=>pickNative(e.currentTarget,"photos")}/>
    <input data-native-picker="files" hidden type="file" disabled={busy} onChange={e=>pickNative(e.currentTarget,"files")}/>
  </>;
}
