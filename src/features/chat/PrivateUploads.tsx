import {documentOutputBytes,documentSections,previewKind} from "../../shared/contracts/document-preview.js";
import {maxChatReferenceBytes,validStoredTextQuestion} from "../../shared/contracts/chat-text-sources.js";
import {useEffect,useRef,useState} from "react";
import {pdfPreviewInputBytes} from "../../shared/contracts/pdf-preview.js";

type Upload={sha256?:string;uploadId:string;artifactId:string;status:string;expectedBytes:number;partBytes:number;partCount:number;reason?:string|null;
  purpose?:"CHAT_TEXT"|"ATTACHMENT";actualMime?:string|null;confirmed?:{partNo:number;bytes:number;sha256:string}[];expired?:boolean};
async function uploadRequest<T>(path:string,csrfToken:string,init?:RequestInit):Promise<T>{
  const controller=new AbortController();
  const timer=window.setTimeout(()=>controller.abort(),path.split("?")[0]?.endsWith("/complete")?45000:25000);
  try{
    const res=await fetch(path,{...init,credentials:"same-origin",cache:"no-store",signal:controller.signal,
      headers:{"x-csrf-token":csrfToken,...init?.headers}});
    const body=await res.json() as {data?:T;error?:{code?:string}};
    if(!res.ok||body.data===undefined)throw Error(body.error?.code??"UPLOAD_UNAVAILABLE");
    return body.data;
  }catch(error){if(controller.signal.aborted)throw Error("BROWSER_REQUEST_TIMEOUT");throw error;}
  finally{window.clearTimeout(timer);}
}
const sha=async(data:ArrayBuffer)=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",data)),n=>n.toString(16).padStart(2,"0")).join("");
type ComparisonReceipt={id:string;digest:string;attachmentIds:string[]};
const opaqueId=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function readComparisonReceipt(key:string):ComparisonReceipt|null{
  try{
    const raw=sessionStorage.getItem(key);
    if(!raw)return null;
    const value=JSON.parse(raw) as Partial<ComparisonReceipt>|null;
    if(value&&typeof value.id==="string"&&opaqueId.test(value.id)&&
      typeof value.digest==="string"&&/^[a-f0-9]{64}$/.test(value.digest)&&Array.isArray(value.attachmentIds)&&
      value.attachmentIds.length>0&&value.attachmentIds.length<=4&&
      value.attachmentIds.every(id=>typeof id==="string"&&opaqueId.test(id))&&
      new Set(value.attachmentIds).size===value.attachmentIds.length){
      return {id:value.id,digest:value.digest,attachmentIds:value.attachmentIds};
    }
  }catch{/* Storage may be unavailable. Never store the question as a fallback. */}
  return null;
}
export type ComposerFile={id:string;name:string;bytes:number};
export function PrivateUploads({remainingBytes=maxChatReferenceBytes,userId,projectId,csrfToken,onSend,onUploadBusy,onComparisonAccepted,onAttach,onFileTransfer}:{remainingBytes?:number;userId:string;projectId?:string;csrfToken:string;onSend?:(artifactId:string,question?:string)=>Promise<void>;onUploadBusy?:(busy:boolean)=>void;onComparisonAccepted?:()=>Promise<void>;onAttach?:(file:ComposerFile)=>void;onFileTransfer?:(busy:boolean)=>void}){
  const scoped=(path:string)=>projectId?path+(path.includes("?")?"&":"?")+"projectId="+encodeURIComponent(projectId):path;
  const call=<T,>(path:string,csrf:string,init?:RequestInit)=>uploadRequest<T>(scoped(path),csrf,init);
  const key="aion.upload."+userId+(projectId?"."+projectId:"");
  const [id,setId]=useState(()=>{try{return sessionStorage.getItem(key)??"";}catch{return "";}});
  const [file,setFile]=useState<File|null>(null);
  const [purpose,setPurpose]=useState<"CHAT_TEXT"|"ATTACHMENT">("CHAT_TEXT");
  const [fileTransfer,setFileTransfer]=useState(false);
  const [busy,setBusy]=useState(false),[status,setStatus]=useState(""),[progress,setProgress]=useState("");
  const [ready,setReady]=useState<Upload|null>(null);
  const running=useRef(false);
  const active=useRef(false);
  useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
  const comparisonKey="aion.pending-comparison.v1."+userId+(projectId?"."+projectId:"");
  const [restoredComparison]=useState(()=>projectId?null:readComparisonReceipt(comparisonKey));
  const [selected,setSelected]=useState<{id:string;name:string}[]>(()=>
    restoredComparison?.attachmentIds.map((id,i)=>({id,name:"Texto privado "+(i+1)}))??[]);
  const [question,setQuestion]=useState("");
  const [storedQuestion,setStoredQuestion]=useState("");
  const [textReady,setTextReady]=useState(false);
  const [pdfPreview,setPdfPreview]=useState<{artifactId:string;text:string}|null>(null);
  const [review,setReview]=useState<{source:string;parts:string[];index:number;copies:Record<number,ComposerFile>}|null>(null);
  async function reviewDocument(source:Upload){
    if(running.current||!source.sha256)return;
    running.current=true;setBusy(true);setStatus("");setReview(null);setPdfPreview(null);
    try{
      let text:string;
      if(source.purpose==="CHAT_TEXT"){
        if(!file||file.size>documentOutputBytes)throw Error("DOCUMENT_TEXT_LIMIT");
        const data=await file.arrayBuffer();
        if(await sha(data)!==source.sha256)throw Error("SOURCE_CHANGED");
        text=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(data);
      }else{
        const result=await call<{text:string;sha256:string;kind:string}>("/api/v1/artifacts/"+encodeURIComponent(source.artifactId)+"/document-text-preview",csrfToken,{method:"POST"});
        if(result.kind!==previewKind(source.actualMime)||result.sha256!==source.sha256)throw Error("SOURCE_CHANGED");
        text=result.text;
      }
      setReview({source:source.artifactId,parts:documentSections(text),index:0,copies:{}});
    }catch(e){
      const code=e instanceof Error?e.message:"";
      setStatus(code==="DOCUMENT_TEXT_LIMIT"?"O texto excede 512 KiB. Nenhuma parte foi anexada.":
        code==="DOCUMENT_PREVIEW_DISABLED"||code==="DOCUMENT_PREVIEW_UNSUPPORTED"?"A leitura desse formato está desativada neste ambiente.":
        code==="SOURCE_CHANGED"?"O arquivo não corresponde à versão verificada. Selecione novamente o original.":
        "Não consegui extrair texto verificável. Arquivos digitalizados podem exigir OCR. Nada foi anexado.");
    }finally{running.current=false;setBusy(false);}
  }
  function prepareFullText(){
    if(!review||running.current||id.trim())return;
    // The reviewed previews have already been checked against the source digest.
    // Rejoin every section rather than a visible excerpt. Do not send it yet.
    const copy=new File(review.parts, "texto-integral-"+review.source.slice(0,8)+".txt",{type:"text/plain"});
    if(copy.size>documentOutputBytes){setStatus("O texto integral excede o limite de 512 KiB.");return;}
    setFile(copy);setPurpose("CHAT_TEXT");
    void upload(copy,"CHAT_TEXT","",false,false);
  }
  function attachPart(){
    if(!review||!onAttach||running.current||id.trim())return;
    const existing=review.copies[review.index];
    if(existing){onAttach(existing);return;}
    const part=review.parts[review.index];
    if(!part?.trim())return;
    const copy=new File([part],"texto-"+review.source.slice(0,8)+"-"+(review.index+1)+"-de-"+review.parts.length+".txt",{type:"text/plain"});
    if(copy.size>remainingBytes){setStatus("Remova os textos já anexados ou envie a pergunta atual antes de adicionar esta parte.");return;}
    setFile(copy);setPurpose("CHAT_TEXT");
    void upload(copy,"CHAT_TEXT","",true,true);
  }
  async function previewPdf(artifactId:string){
    if(running.current)return;
    running.current=true;setBusy(true);setStatus("");setPdfPreview(null);setReview(null);
    try{
      const result=await call<{text:string;sha256:string}>("/api/v1/artifacts/"+encodeURIComponent(artifactId)+"/pdf-text-preview",csrfToken,{method:"POST"});
      setPdfPreview({artifactId,text:result.text});
    }catch(e){
      const c=e instanceof Error?e.message:"";
      setStatus(c==="PDF_NO_EXTRACTABLE_TEXT"?"O PDF não tem texto extraível. PDFs digitalizados precisam de OCR.":
        c==="PDF_PREVIEW_OUTPUT_LIMIT"?"O texto passa do limite da prévia. Nenhum trecho foi cortado; use um PDF menor ou envie TXT.":
        c==="PDF_PREVIEW_NOT_ENABLED"?"A leitura de PDF ainda não está habilitada neste ambiente.":
        c==="PDF_PREVIEW_INPUT_LIMIT"?"O PDF é maior que o limite de 2 MiB da prévia.":
        "Não consegui preparar a prévia do PDF. O arquivo original continua guardado.");
    }finally{running.current=false;setBusy(false);}
  }
  const request=useRef(restoredComparison);
  const [comparisonPending,setComparisonPending]=useState(Boolean(restoredComparison));
  const [rebuildingComparison,setRebuildingComparison]=useState(Boolean(restoredComparison));
  const advancedPanel=useRef<HTMLDetailsElement>(null);
  useEffect(()=>{if(restoredComparison&&advancedPanel.current)advancedPanel.current.open=true;},[restoredComparison]);

  function clearComparison(){
    sessionStorage.removeItem(comparisonKey);
    request.current=null;
    setComparisonPending(false);
    setRebuildingComparison(false);
  }

  async function submitComparison(){
    if(projectId||(!onSend&&!request.current)||!selected.length||!question.trim()||running.current)return;
    running.current=true;setBusy(true);setStatus("");
    try{
      const payload={text:question,attachmentIds:selected.map(x=>x.id)};
      const receiptId=request.current?.id??crypto.randomUUID();
      const digest=await sha(new TextEncoder().encode(JSON.stringify([receiptId,payload])).buffer);
      if(request.current&&request.current.digest!==digest){
        setStatus("O pedido não é idêntico ao anterior. Confira a pergunta e a ordem dos mesmos arquivos. Nada foi enviado.");
        return;
      }
      if(!request.current){
        const receipt={id:receiptId,digest,attachmentIds:payload.attachmentIds};
        try{sessionStorage.setItem(comparisonKey,JSON.stringify(receipt));}
        catch{setStatus("O navegador não conseguiu guardar o identificador de recuperação. Nada foi enviado.");return;}
        request.current=receipt;
      }
      setComparisonPending(true);
      setRebuildingComparison(false);
      await call("/api/v1/chat/messages",csrfToken,{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({...payload,clientMessageId:receiptId})});
      try{clearComparison();setQuestion("");setSelected([]);setStatus("Pedido aceito. Acompanhe a resposta no chat.");}
      catch{setStatus("Pedido aceito. O registro local não pôde ser limpo. Não é necessário reenviar.");}
      if(active.current)await onComparisonAccepted?.().catch(()=>{});
    }catch(error){
      const code=error instanceof Error?error.message:"";
      const rejected=["CHAT_REFERENCE_TOO_LARGE","CHAT_REFERENCE_NOT_FOUND","CHAT_REFERENCE_CHANGED","INVALID_BODY","INVALID_MESSAGE","REFERENCES_NOT_SUPPORTED"].includes(code);
      if(rejected){try{clearComparison();}catch{/* Keep the receipt if storage cannot be updated. */}}
      setStatus(!request.current&&!rejected?"Não consegui preparar um identificador seguro. Nada foi enviado.":
        code==="CHAT_REFERENCE_TOO_LARGE"?"Os textos ultrapassam o limite combinado. Use arquivos menores.":
        code==="CHAT_REFERENCE_NOT_FOUND"||code==="CHAT_REFERENCE_CHANGED"?"Um texto foi removido ou mudou. Selecione a versão atual.":
        code==="BROWSER_REQUEST_TIMEOUT"?"O navegador parou de esperar; o servidor pode ter recebido o pedido. Tente o mesmo envio.":"Envio não confirmado. Tente o mesmo envio.");
    }finally{running.current=false;setBusy(false);}
  }
  function remember(value:string){setId(value);try{if(value)sessionStorage.setItem(key,value);else sessionStorage.removeItem(key);}catch{/* resumable by ID */}}
  // Do not reload the app while a comparison may have been accepted without a receipt.
  useEffect(()=>{onUploadBusy?.(busy||comparisonPending);return()=>onUploadBusy?.(false);},[busy,comparisonPending,onUploadBusy]);
  useEffect(()=>{onFileTransfer?.(fileTransfer);return()=>onFileTransfer?.(false);},[fileTransfer,onFileTransfer]);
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
    void upload(choice,nextPurpose,"",nextPurpose==="CHAT_TEXT"&&!!onAttach&&choice.size<=maxChatReferenceBytes);
  }
  function attachReady(artifact:Upload,selected:File|null){
    if(active.current&&artifact.purpose==="CHAT_TEXT")onAttach?.({id:artifact.artifactId,name:selected?.name??"Texto privado",bytes:artifact.expectedBytes});
  }
  async function upload(selectedFile:File|null=file,selectedPurpose=purpose,resumeId=id,attachToComposer=false,copyPart=false){
    if(!selectedFile||running.current)return;
    if(!copyPart&&!resumeId)setReview(null);
    running.current=true;setBusy(true);setFileTransfer(true);setStatus("");setReady(null);setPdfPreview(null);
    try{
      let upload:Upload;
      if(resumeId.trim())upload=await call<Upload>("/api/v1/uploads/"+encodeURIComponent(resumeId.trim()),csrfToken);
      else{
        upload=await call<Upload>("/api/v1/uploads",csrfToken,{method:"POST",headers:{"content-type":"application/json"},
          body:JSON.stringify({displayName:selectedFile.name,mimeType:selectedPurpose==="CHAT_TEXT"?"text/plain":selectedFile.type||"application/octet-stream",expectedBytes:selectedFile.size,purpose:selectedPurpose})});
        remember(upload.uploadId);
      }
      if(upload.expectedBytes!==selectedFile.size)throw Error("Selecione o arquivo original, com o mesmo tamanho.");
      if(upload.status==="READY"){
        // A resumed ID can point to another same-sized upload. Verify every part
        // before associating the local file name with the stored source.
        const parts=new Map((upload.confirmed??[]).map(p=>[p.partNo,p]));
        if(parts.size!==upload.partCount)throw Error("Não consegui verificar todas as partes do arquivo salvo.");
        for(let n=1;n<=upload.partCount;n++){
          const part=selectedFile.slice((n-1)*upload.partBytes,n*upload.partBytes);
          const stored=parts.get(n);
          if(!stored||stored.bytes!==part.size||stored.sha256!==await sha(await part.arrayBuffer()))
            throw Error("O conteúdo selecionado diverge do arquivo salvo. Selecione o original.");
        }
        remember("");setReady(upload);setTextReady(upload.purpose==="CHAT_TEXT");setStatus("Arquivo já verificado.");if(attachToComposer)attachReady(upload,selectedFile);return;}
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
      if(result.status==="READY"){remember("");setReady(result);setTextReady(result.purpose==="CHAT_TEXT");setStatus("Arquivo verificado e armazenado.");if(copyPart&&review&&result.purpose==="CHAT_TEXT"){
        const verified={id:result.artifactId,name:selectedFile.name,bytes:result.expectedBytes};
        setReview({...review,copies:{...review.copies,[review.index]:verified}});
      }
      if(attachToComposer)attachReady(result,selectedFile);}
      else setStatus("Arquivo indisponível: "+(result.reason??result.status));
    }catch(e){setStatus(e instanceof Error&&e.message==="BROWSER_REQUEST_TIMEOUT"?"O navegador parou de esperar. Se há um ID de upload, selecione o arquivo original e retome.":e instanceof Error?e.message:"Upload indisponível. Preserve o ID para retomar.");}
    finally{running.current=false;setBusy(false);setFileTransfer(false);}
  }
  async function cancel(){
    if(!id.trim()||running.current)return;
    running.current=true;setBusy(true);
    try{await call("/api/v1/uploads/"+encodeURIComponent(id.trim()),csrfToken,{method:"DELETE"});remember("");setReady(null);setStatus("Upload cancelado. A liberação da quota depende da limpeza verificada.");}
    catch(e){setStatus(e instanceof Error?e.message:"Cancelamento não confirmado.");}
    finally{running.current=false;setBusy(false);}
  }
  return <>
    <details ref={advancedPanel} data-uploads-advanced className="rounded-lg border border-slate-700 p-3">
    <summary>Arquivos privados e opções de upload</summary>
    <div className="grid gap-2 mt-2">
      <p className="text-sm text-slate-400">Uploads em partes após homologação do armazenamento. Se interromper, selecione o mesmo arquivo e retome pelo ID.</p>
      <label>Tipo<select value={purpose} disabled={busy} onChange={e=>setPurpose(e.target.value==="CHAT_TEXT"?"CHAT_TEXT":"ATTACHMENT")}>
        <option value="CHAT_TEXT">Texto UTF-8</option><option value="ATTACHMENT">Anexo (quarentena até verificação)</option></select></label>
      <input aria-label="Selecionar arquivo privado" type="file" disabled={busy} accept={purpose==="CHAT_TEXT"?".txt,text/plain":undefined} onChange={e=>{setReady(null);setReview(null);setPdfPreview(null);setFile(e.target.files?.[0]??null);}}/>
      <label>ID para retomar<input className="w-full rounded border border-slate-600 bg-slate-900" value={id} disabled={busy} onChange={e=>{setReady(null);setReview(null);setPdfPreview(null);remember(e.target.value);}}/></label>
      <button type="button" disabled={busy||!file} onClick={()=>void upload()}>{busy?"Processando…":id?"Retomar upload":"Iniciar upload"}</button>
      <button type="button" disabled={busy||!id||Boolean(ready)} onClick={()=>void cancel()}>Cancelar upload incompleto</button>
      <button type="button" disabled={busy||!!id} onClick={()=>{remember("");setReady(null);setFile(null);setProgress("");setStatus("");setPdfPreview(null);setReview(null);}}>Novo upload</button>
      {progress&&<p aria-live="polite">{progress}</p>}{status&&<p role="status">{status}</p>}
      {file&&<p className="text-sm break-words">{file.name}</p>}
      {ready&&<a href={scoped("/api/v1/artifacts/"+ready.artifactId+"/content")} className="text-sky-300">Baixar arquivo privado verificado</a>}
      {ready&&!textReady&&<p className="text-sm">Arquivo guardado. Nenhum conteúdo foi enviado ao chat.</p>}
      {ready?.actualMime==="application/pdf"&&ready.expectedBytes<=pdfPreviewInputBytes&&<button type="button" disabled={busy}
        onClick={()=>void previewPdf(ready.artifactId)}>Ver texto do PDF</button>}
      {ready?.actualMime?.startsWith("image/")&&<p className="text-sm">A imagem está armazenada. Este anexo ainda não oferece análise visual nem OCR no chat.</p>}
      {ready&&previewKind(ready.actualMime)&&ready.actualMime!=="application/pdf"&&ready.expectedBytes>pdfPreviewInputBytes&&<p>Prévia de documentos disponível até 2 MiB.</p>}
      {ready?.actualMime==="application/pdf"&&ready.expectedBytes>pdfPreviewInputBytes&&<p className="text-sm">Prévia de texto disponível apenas para PDFs de até 2 MiB.</p>}
      {ready&&pdfPreview?.artifactId===ready.artifactId&&<label>Texto extraído para revisão. Copie só o que você quiser enviar.
        <textarea readOnly rows={8} value={pdfPreview.text} className="w-full rounded border border-slate-600 bg-slate-900"/>
      </label>}
      {ready&&(onAttach||onSend)&&!review&&ready.sha256&&((previewKind(ready.actualMime)&&ready.expectedBytes<=pdfPreviewInputBytes)||
        (textReady&&ready.expectedBytes>maxChatReferenceBytes&&ready.expectedBytes<=documentOutputBytes))&&
        <button type="button" disabled={busy||!!id} onClick={()=>void reviewDocument(ready)}>Revisar texto e escolher partes para o chat</button>}
      {ready&&textReady&&ready.expectedBytes>documentOutputBytes&&<p>Acima de 512 KiB a seleção de trechos não está disponível.</p>}
      {review&&(onAttach||onSend)&&<section className="grid gap-2" aria-label="Trechos do documento">
        <p>Parte {review.index+1} de {review.parts.length} · texto extraído, sem imagens. Cada parte anexada cria uma cópia privada que permanece mesmo se você apagar o original. Só as partes escolhidas acompanham sua pergunta.</p>
        <textarea aria-label="Texto da parte selecionada" readOnly rows={8} key={review.index} value={review.parts[review.index]} className="w-full rounded border border-slate-600 bg-slate-900"/>
        <div className="flex gap-3">
          <button type="button" disabled={busy||review.index===0} onClick={()=>setReview({...review,index:review.index-1})}>Anterior</button>
          <button type="button" disabled={busy||review.index+1>=review.parts.length} onClick={()=>setReview({...review,index:review.index+1})}>Próxima</button>
        </div>
        {onAttach&&<button type="button" disabled={busy||!!id||!review.parts[review.index]?.trim()} onClick={attachPart}>Anexar parte {review.index+1} ao próximo pedido</button>}
        {onSend&&ready?.purpose!=="CHAT_TEXT"&&<button type="button" disabled={busy||!!id} onClick={prepareFullText}>Preparar texto integral para análise</button>}
        <button type="button" disabled={busy} onClick={()=>setReview(null)}>Fechar revisão</button>
      </section>}
      {ready&&onAttach&&textReady&&!review&&ready.expectedBytes<=maxChatReferenceBytes&&<button type="button" disabled={busy} onClick={()=>attachReady(ready,file)}>Anexar ao próximo pedido</button>}
      {ready&&onSend&&!review&&textReady&&<section className="grid gap-2" aria-label="Analisar texto integral">
        <label>Pergunta sobre o texto integral
          <textarea value={storedQuestion} maxLength={600} rows={2} disabled={busy} onChange={e=>setStoredQuestion(e.target.value)} placeholder="Ex.: Resuma os pontos principais"/>
        </label>
        {storedQuestion.trim()&&!validStoredTextQuestion(storedQuestion)&&<p role="status">Use uma pergunta de até 600 bytes.</p>}
        <button type="button" disabled={busy||!!storedQuestion.trim()&&!validStoredTextQuestion(storedQuestion)}
          onClick={()=>void onSend(ready.artifactId,storedQuestion.trim()||undefined)}>{storedQuestion.trim()?"Analisar texto integral":"Enviar texto como mensagem ao AION"}</button>
        <p className="text-sm text-slate-400">O texto integral será enviado ao modelo escolhido; documentos grandes podem ser processados em etapas, com custo conforme o orçamento. A análise com pergunta não oferece ferramentas de execução externa.</p>
      </section>}
      {ready&&(onSend||comparisonPending)&&!review&&textReady&&ready.expectedBytes<=maxChatReferenceBytes&&<button type="button" disabled={busy||comparisonPending||selected.length>=4||selected.some(x=>x.id===ready.artifactId)}
        onClick={()=>setSelected(s=>[...s,{id:ready.artifactId,name:file?.name??"Texto privado"}])}>Adicionar à comparação</button>}
      {(selected.length>0||comparisonPending)&&<section className="grid gap-2" aria-label="Comparar textos privados">
        <p>Textos na ordem de envio. Para adicionar outro, use Novo upload. O limite combinado é de 12 KB e pode ser menor conforme o contexto do chat.</p>
        {rebuildingComparison&&<p role="status">Há um envio sem confirmação nesta aba. Confira o histórico. Os arquivos originais já estão selecionados na ordem do envio. Para tentar o mesmo pedido, reescreva a pergunta original. Nada é reenviado sozinho.</p>}
        <ol>{selected.map(entry=><li key={entry.id}>{entry.name} <button type="button" disabled={busy||comparisonPending} onClick={()=>setSelected(s=>s.filter(x=>x.id!==entry.id))}>Remover</button></li>)}</ol>
        <label>Pergunta sobre os textos<textarea className="w-full rounded border border-slate-600 bg-slate-900" value={question} maxLength={4000} disabled={busy||(comparisonPending&&!rebuildingComparison)} onChange={ev=>setQuestion(ev.target.value)}/></label>
        <button type="button" disabled={busy||(!onSend&&!comparisonPending)||!selected.length||!question.trim()} onClick={()=>void submitComparison()}>{comparisonPending?"Tentar o mesmo envio":"Enviar com os textos selecionados"}</button>
        {comparisonPending&&<button type="button" disabled={busy} onClick={()=>{
          if(window.confirm("Abandonar a recuperação local? Isso não cancela o envio anterior. Repita apenas se souber que ele não foi aceito.")){
            try{clearComparison();setStatus("Edição liberada. Confira o histórico antes de enviar outra cópia.");}
            catch{setStatus("Não consegui remover o identificador salvo. O envio anterior continua pendente.");}
          }
        }}>Liberar edição local</button>}
      </section>}
    </div>
    </details>
    <input data-native-picker="camera" hidden type="file" accept="image/*" capture="environment" disabled={busy} onChange={e=>pickNative(e.currentTarget,"camera")}/>
    <input data-native-picker="photos" hidden type="file" accept="image/*" disabled={busy} onChange={e=>pickNative(e.currentTarget,"photos")}/>
    <input data-native-picker="files" hidden type="file" disabled={busy} onChange={e=>pickNative(e.currentTarget,"files")}/>
  </>;
}
