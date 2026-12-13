import { useCallback,useEffect,useRef,useState,type FormEvent } from "react";
import {PrivateUploads} from "./PrivateUploads.js";
type Message={id:string;seq:number;version:number;role:string;status:string;preview:string|null;contentText:string|null;contentDeferred:boolean;generationId?:string|null;taskStatus?:string|null;taskReason?:string|null};
type History={conversationId:string|null;messages:Message[];nextCursor:string|null;admissionEnabled:boolean;storedTextEnabled?:boolean};
type Pending={clientMessageId:string;text:string};
async function api<T>(path:string,init?:RequestInit):Promise<T>{
  const res=await fetch(path,{credentials:"same-origin",cache:"no-store",...init});
  const body=await res.json() as {data?:T;error?:{code?:string}};
  if(!res.ok||body.data===undefined)throw Error(body.error?.code??"REQUEST_UNAVAILABLE");
  return body.data;
}
export function PersistentChat({userId,csrfToken}:{userId:string;csrfToken:string}){
  const storageKey="aion.pending."+userId;
  const [pending,setPending]=useState<Pending|null>(()=>{try{const s=sessionStorage.getItem(storageKey);return s?JSON.parse(s) as Pending:null;}catch{return null;}});
  const [draft,setDraft]=useState(pending?.text??"");
  const [messages,setMessages]=useState<Message[]>([]);
  const [segments,setSegments]=useState<Record<string,{generationId:string;text:string;after:number;hasMore:boolean;version:number}>>({});
  const reading=useRef(new Set<string>());
  const [cursor,setCursor]=useState<string|null>(null);
  const [enabled,setEnabled]=useState(false),[storedEnabled,setStoredEnabled]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const flight=useRef(false);
  const storedIds=useRef(new Map<string,string>());
  const mounted=useRef(false);
  const load=useCallback(async(older?:string)=>{
    const data=await api<History>("/api/v1/chat/messages"+(older?"?cursor="+encodeURIComponent(older):""));
    if(!mounted.current)return;
    setMessages(current=>{
      const byId=new Map(current.map(m=>[m.id,m]));
      for(const m of data.messages)byId.set(m.id,m);
      return [...byId.values()].sort((a,b)=>a.seq-b.seq);
    });
    if(older||messages.length===0)setCursor(data.nextCursor);
    setEnabled(data.admissionEnabled);setStoredEnabled(Boolean(data.storedTextEnabled));setError("");
  },[messages.length]);
  const initial=useRef(load);initial.current=load;
  useEffect(()=>{mounted.current=true;void initial.current().catch(()=>{if(mounted.current)setError("Histórico indisponível. Tente novamente.");});return()=>{mounted.current=false;};},[]);
  const outstanding=messages.some(m=>m.role==="USER"&&["QUEUED","RUNNING","RECONCILING","RETRY_SCHEDULED"].includes(m.taskStatus??""));
  useEffect(()=>{
    if(!outstanding||!enabled)return;
    const timer=setInterval(()=>{if(document.visibilityState==="visible")void initial.current().catch(()=>{});},15000);
    return()=>clearInterval(timer);
  },[outstanding,enabled]);
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!enabled||flight.current||!draft.trim())return;
    const p=pending?.text===draft?pending:{text:draft,clientMessageId:crypto.randomUUID()};
    if(new TextEncoder().encode(JSON.stringify(p)).byteLength>24000){setError("Esta mensagem excede o transporte atual. Use Arquivos privados para enviar um texto em partes.");return;}
    flight.current=true;setBusy(true);setPending(p);setError("");
    try{sessionStorage.setItem(storageKey,JSON.stringify(p));}catch{/* retry still works in this tab */}
    try{
      await api("/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify(p)});
      if(!mounted.current)return;
      try{sessionStorage.removeItem(storageKey);}catch{/* storage unavailable */}
      setPending(null);setDraft("");await load();
    }catch{if(mounted.current)setError("Envio não confirmado. Tente novamente com o mesmo identificador.");}
    finally{flight.current=false;if(mounted.current)setBusy(false);}
  }
  async function sendStored(artifactId:string){
    if(!enabled||!storedEnabled||flight.current)return;
    const key="aion.stored."+userId+"."+artifactId;
    let clientMessageId=storedIds.current.get(artifactId)??crypto.randomUUID();
    try{const saved=sessionStorage.getItem(key);if(saved)clientMessageId=saved;else sessionStorage.setItem(key,clientMessageId);}catch{/* keep the ID in this tab */}
    storedIds.current.set(artifactId,clientMessageId);
    flight.current=true;setBusy(true);setError("");
    try{await api("/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify({clientMessageId,contentRef:artifactId})});await load();}
    catch{setError("Envio do texto não confirmado. Retome pelo mesmo arquivo.");}
    finally{flight.current=false;if(mounted.current)setBusy(false);}
  }
  async function expand(m:Message){
    if(reading.current.has(m.id))return;
    reading.current.add(m.id);
    try{
      if(m.generationId){
        const previous=segments[m.id],after=previous?.generationId===m.generationId?previous.after:0;
        const page=await api<{kind:string;generationId:string;segments:{segmentNo:number;text:string}[];after:number;hasMore:boolean}>("/api/v1/chat/messages/"+m.id+"/segments?generationId="+encodeURIComponent(m.generationId)+"&after="+after+"&limit=16");
        if(page.kind!=="PAGE"||page.generationId!==m.generationId)throw Error("GENERATION_CHANGED");
        setSegments(old=>({...old,[m.id]:{generationId:page.generationId,text:(previous?.generationId===page.generationId?previous.text:"")+page.segments.map(s=>s.text).join(""),after:page.after,hasMore:page.hasMore,version:m.version}}));return;
      }
      const data=await api<{text:string|null;generationId:string|null;downloadPath?:string}>("/api/v1/chat/messages/"+m.id+"/content");
      if(data.text===null){if(data.downloadPath&&/^\/api\/v1\/artifacts\/[0-9a-f-]{36}\/content$/i.test(data.downloadPath)){window.location.assign(data.downloadPath);return;}setError("O conteúdo segmentado ainda requer leitura dedicada.");return;}
      setMessages(current=>current.map(x=>x.id===m.id?{...x,contentText:data.text,contentDeferred:false}:x));
    }catch{setError("Não foi possível carregar o conteúdo privado.");}finally{reading.current.delete(m.id);}
  }
  return <section aria-label="Conversa AION" className="w-full text-left rounded-xl border border-slate-700 p-4 space-y-3">
    <p className="text-slate-200">E aí, Barboza! Como posso ajudar hoje?</p>
    {!enabled&&<p role="status" className="text-amber-300">Histórico privado disponível após homologação. Envio bloqueado até habilitar o executor real.</p>}
    {error&&<p role="alert" className="text-amber-300">{error}</p>}
    <div className="flex gap-4"><button type="button" onClick={()=>void load().catch(()=>setError("Histórico indisponível."))}>Atualizar</button>
    {cursor&&<button type="button" onClick={()=>void load(cursor).catch(()=>setError("Página indisponível."))}>Mensagens anteriores</button>}</div>
    <ol aria-label="Histórico" className="max-h-[55vh] overflow-auto space-y-3" aria-live="polite">
      {messages.map(m=><li key={m.id} className="whitespace-pre-wrap break-words"><strong>{m.role==="USER"?"Você":"A.I.O.N."}: </strong>{segments[m.id]&&segments[m.id]?.generationId===m.generationId?segments[m.id]?.text:m.contentText??m.preview??""}
        {m.contentDeferred&&(!segments[m.id]||segments[m.id]?.generationId!==m.generationId||segments[m.id]?.hasMore||segments[m.id]?.version!==m.version||m.status==="STREAMING")&&<button className="block text-sky-300" type="button" onClick={()=>void expand(m)}>{segments[m.id]?"Carregar novos segmentos":"Abrir conteúdo"}</button>}
        <small className="block text-slate-400">{m.taskStatus??m.status}{m.taskReason==="CONTEXT_CHUNK_NEXT"?" — Processando trechos do texto original":m.taskReason==="CHUNK_OUTPUT_REQUIRES_REVIEW"?" — Texto preservado; consolidação incompleta":m.taskReason==="CONTEXT_REQUIRES_CHUNKING"?" — Entrada requer processamento em partes":m.taskReason==="RESPONSE_CONTINUATION"?" — Continuando resposta":""}</small></li>)}
    </ol>
    <PrivateUploads userId={userId} csrfToken={csrfToken} onSend={enabled&&storedEnabled&&!busy?sendStored:undefined}/>
    <form onSubmit={e=>void submit(e)} className="grid gap-2">
      <label htmlFor="aion-message">Mensagem</label>
      <textarea id="aion-message" rows={4} value={draft} disabled={busy||!enabled} onChange={e=>setDraft(e.target.value)} className="rounded-lg border border-slate-600 bg-slate-900 p-3"/>
      <button type="submit" disabled={!enabled||busy||!draft.trim()} className="rounded-lg bg-sky-500 p-2 disabled:opacity-50">{busy?"Enviando…":pending?.text===draft?"Tentar novamente":"Enviar"}</button>
    </form>
  </section>;
}
