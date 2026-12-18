import {PersonalMemoryPanel} from "./PersonalMemoryPanel.js";
import {exportLoadedProjectHistory,readProjectHistoryText} from "./history-download.js";
import {PersistentChat} from "../chat/PersistentChat.js";
import {useEffect,useRef,useState,type FormEvent} from "react";
import {z} from "zod";

const projectModes=["BUSINESS","CREATIVE","CODE","PERSONAL"] as const;
type ProjectMode=typeof projectModes[number];
const modeLabels:Record<ProjectMode,string>={BUSINESS:"Business",CREATIVE:"Creative",CODE:"Code",PERSONAL:"Personal"};
const projectSchema=z.object({id:z.string().uuid(),name:z.string(),description:z.string().nullable(),status:z.literal("ACTIVE"),mode:z.enum(projectModes).optional(),version:z.number().int().min(1).max(2147483647).optional()});
const messageSchema=z.object({id:z.string().uuid(),seq:z.number().int(),role:z.enum(["USER","ASSISTANT"]),text:z.string().nullable(),version:z.number().int().positive().optional(),
  bodyKind:z.enum(["INLINE","PRIVATE_TEXT","SEGMENTS"]).optional(),generationId:z.string().uuid().nullable().optional()});
const projectsSchema=z.object({data:z.object({items:z.array(projectSchema),nextCursor:z.string().nullable()})});
const historySchema=z.object({data:z.object({projectId:z.string().uuid(),items:z.array(messageSchema),nextCursor:z.string().nullable()})});
type Project=z.infer<typeof projectSchema>;
type Page<T>={items:T[];nextCursor:string|null};
type State<T>={items:T[];nextCursor:string|null;retryCursor?:string;status:"loading"|"ready"|"unavailable"|"disabled"};

async function getPage<T>(path:string,cursor:string|null,signal:AbortSignal,parse:(value:unknown)=>Page<T>){
  const url=new URL(path,window.location.origin);
  if(cursor)url.searchParams.set("cursor",cursor);
  let res:Response;
  try{res=await fetch(url,{credentials:"same-origin",cache:"no-store",signal});}
  catch{return {status:"transient" as const};}
  if(res.status===429||res.status>=500)return {status:"transient" as const};
  if(res.status===404)return {status:"disabled" as const};
  if(!res.ok)throw Error("PROJECTS_UNAVAILABLE");
  return {status:"ready" as const,page:parse(await res.json())};
}
const parseProjects=(x:unknown)=>projectsSchema.parse(x).data;
const readHistory=(projectId:string)=>(x:unknown)=>{
  const page=historySchema.parse(x).data;
  if(page.projectId!==projectId)throw Error("PROJECT_HISTORY_SCOPE_MISMATCH");
  return page;
};
function usePage<T>(path:string,parse:(value:unknown)=>Page<T>,prepend=false){
  const [request,setRequest]=useState<{cursor:string|null}>({cursor:null});
  const [state,setState]=useState<State<T>>({items:[],nextCursor:null,status:"loading"});
  useEffect(()=>{
    const controller=new AbortController();
    void (async()=>{
      try{
        const result=await getPage(path,request.cursor,controller.signal,parse);
        if(controller.signal.aborted)return;
        if(result.status==="disabled"){setState({items:[],nextCursor:null,status:"disabled"});return;}
        if(result.status==="transient"){
          const cursor=request.cursor;
          if(prepend&&cursor)setState(old=>({items:old.items,nextCursor:null,retryCursor:cursor,status:"unavailable"}));
          else setState({items:[],nextCursor:null,status:"unavailable"});
          return;
        }
        setState(old=>({items:request.cursor?(prepend?[...result.page.items,...old.items]:[...old.items,...result.page.items]):result.page.items,
          nextCursor:result.page.nextCursor,status:"ready"}));
      }catch{
        if(!controller.signal.aborted)setState({items:[],nextCursor:null,status:"unavailable"});
      }
    })();
    return ()=>controller.abort();
  },[path,request,parse,prepend]);
  const load=(cursor:string|null)=>{
    setState(old=>({items:cursor?old.items:[],nextCursor:null,status:"loading"}));
    setRequest({cursor});
  };
  return {state,load};
}
const secondary="rounded-lg border border-slate-500 px-3 py-2 text-white hover:border-sky-300 focus-visible:outline-sky-300";

const memoryItem=z.object({id:z.string().uuid(),type:z.string(),content:z.string().max(4000),
  version:z.number().int().positive(),source_id:z.string().uuid(),source_version:z.string()});
const memoryResponse=z.object({data:z.object({projectId:z.string().uuid(),items:z.array(memoryItem).max(20)})});
const memoryChange=z.object({data:z.object({id:z.string().uuid(),version:z.number().int(),status:z.enum(["ACTIVE","REVOKED"])})});
type MemoryItem=z.infer<typeof memoryItem>;

function ProjectMemories({projectId,csrfToken}:{projectId:string;csrfToken:string}){
  const path="/api/v1/projects/"+projectId+"/memory";
  const [items,setItems]=useState<MemoryItem[]>([]);
  const [state,setState]=useState<"idle"|"busy"|"ready"|"disabled"|"unavailable">("idle");
  const [notice,setNotice]=useState("");
  const [edit,setEdit]=useState<{item:MemoryItem;value:string}|null>(null);
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  async function request(action:"read"|"correct"|"forget",item?:MemoryItem,value?:string){
    if(flight.current||state==="disabled")return;
    const body=action==="correct"?value?.trim():undefined;
    if(action==="correct"&&(!body||new TextEncoder().encode(body).byteLength>4000)){setNotice("Use até 4.000 bytes de texto.");return;}
    if(action!=="read"&&!item)return;
    const controller=new AbortController();flight.current=controller;setState("busy");setNotice("");
    try{
      const res=await fetch(action==="read"?path:path+"/"+item!.id+"/"+action,{
        credentials:"same-origin",cache:"no-store",signal:controller.signal,
        ...(action==="read"?{}:{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},
          body:JSON.stringify({expectedVersion:item!.version,...(body!==undefined?{content:body}:{})})})});
      if(controller.signal.aborted)return;
      if(res.status===404){setItems([]);setEdit(null);setState("disabled");return;}
      if(!res.ok)throw Error("MEMORY_UNCONFIRMED");
      const raw:unknown=await res.json();
      if(controller.signal.aborted)return;
      if(action==="read"){
        const data=memoryResponse.parse(raw).data;
        if(data.projectId!==projectId)throw Error("MEMORY_SCOPE_MISMATCH");
        setItems(data.items);setEdit(null);
      }else{
        const data=memoryChange.parse(raw).data;
        if(data.id!==item!.id||data.version!==item!.version+1||data.status!==(action==="forget"?"REVOKED":"ACTIVE"))throw Error("MEMORY_RECEIPT_MISMATCH");
        setItems(old=>old.filter(m=>m.id!==item!.id));setEdit(null);
        setNotice(action==="forget"?"Memória removida da recuperação. A mensagem de origem permanece no histórico.":"Correção salva. Atualize a lista para consultar a versão nova.");
      }
      setState("ready");
    }catch{if(!controller.signal.aborted){setItems([]);setEdit(null);setState("unavailable");setNotice("Não foi possível confirmar. Atualize a lista antes de repetir.");}}
    finally{if(flight.current===controller)flight.current=null;}
  }
  return <section aria-label="Memórias confirmadas do projeto" className="mt-5 space-y-2 border-t border-slate-600 pt-4">
    <h3 className="font-semibold">Memórias confirmadas</h3>
    <button type="button" className={secondary} disabled={state==="busy"||state==="disabled"} onClick={()=>void request("read")}>
      {state==="busy"?"Aguarde…":state==="idle"?"Consultar memórias":"Atualizar memórias"}</button>
    {notice&&<p role="status">{notice}</p>}
    {state==="disabled"&&<p role="status">Memória indisponível neste projeto.</p>}
    {state==="ready"&&!items.length&&!notice&&<p role="status">Nenhuma memória confirmada.</p>}
    {!!items.length&&<ul className="space-y-3">{items.map(item=><li key={item.id} className="rounded bg-slate-800 p-3">
      <p className="whitespace-pre-wrap break-words">{item.content}</p>
      <small className="block text-slate-300">Origem no histórico: {item.source_id} · versão {item.source_version}</small>
      {edit?.item.id===item.id?<form onSubmit={e=>{e.preventDefault();void request("correct",item,edit.value);}} className="space-y-2">
        <label className="block">Corrigir memória<textarea value={edit.value} maxLength={4000} required disabled={state==="busy"}
          onChange={e=>setEdit({item,value:e.target.value})} className="block w-full rounded bg-slate-900 p-2"/></label>
        <button type="submit" className={secondary} disabled={state==="busy"}>Salvar correção</button>
        <button type="button" className={secondary} disabled={state==="busy"} onClick={()=>setEdit(null)}>Cancelar</button>
      </form>:<div className="flex flex-wrap gap-2">
        <button type="button" className={secondary} disabled={state!=="ready"} onClick={()=>setEdit({item,value:item.content})}>Corrigir</button>
        <button type="button" className={secondary} disabled={state!=="ready"} onClick={()=>{
          if(window.confirm("Remover esta memória das próximas consultas? O histórico não será apagado."))void request("forget",item);
        }}>Remover da memória</button>
      </div>}
    </li>)}</ul>}
  </section>;
}

function ProjectHistory({project}:{project:Project}){
  const [parse]=useState(()=>readHistory(project.id));
  const {state,load}=usePage("/api/v1/projects/"+project.id+"/chat/history?limit=25&references=1",parse,true);
  const [open,setOpen]=useState<{id:string;text:string}>(),[busy,setBusy]=useState<string|null>(null),[notice,setNotice]=useState("");
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  function saveLocal(text:string,suffix:string){
    const url=URL.createObjectURL(new Blob([text],{type:"text/plain;charset=utf-8"}));
    const link=document.createElement("a");link.href=url;link.download="aion-projeto-"+project.id.slice(0,8)+"-"+suffix+".txt";
    document.body.append(link);link.click();link.remove();window.setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  async function exportLoaded(){
    if(flight.current)return;
    const items=state.items.slice(-25).flatMap(m=>m.bodyKind&&m.version?
      [{seq:m.seq,role:m.role,item:{id:m.id,version:m.version,bodyKind:m.bodyKind,generationId:m.generationId??null}}]:[]);
    if(!items.length)return;
    const controller=new AbortController();flight.current=controller;setBusy("batch");setNotice("");
    try{
      const text=await exportLoadedProjectHistory(project.id,items,controller.signal);
      if(!controller.signal.aborted)saveLocal(text,"recentes");
    }catch{
      if(!controller.signal.aborted)setNotice("Não consegui verificar todas as mensagens selecionadas ou o total excedeu 16 MiB. Nenhum arquivo parcial foi salvo.");
    }finally{if(flight.current===controller){flight.current=null;if(!controller.signal.aborted)setBusy(null);}}
  }
  async function access(message:z.infer<typeof messageSchema>,download:boolean){
    if(flight.current||!message.bodyKind||!message.version)return;
    const controller=new AbortController();flight.current=controller;setBusy(message.id);setNotice("");setOpen(undefined);
    try{
      const text=await readProjectHistoryText(project.id,{id:message.id,version:message.version,bodyKind:message.bodyKind,generationId:message.generationId??null},controller.signal);
      if(controller.signal.aborted)return;
      if(download)saveLocal(text,message.id.slice(0,8));
      else if(text.length>256000)setNotice("A mensagem completa é grande demais para abrir na tela. Use Baixar texto.");
      else setOpen({id:message.id,text});
    }catch(error){
      if(!controller.signal.aborted)setNotice(error instanceof Error&&error.message==="HISTORY_EXPORT_LIMIT"?
        "A mensagem excede o limite de 16 MiB da exportação local. Nenhum arquivo parcial foi salvo.":
        "Não foi possível confirmar o texto completo nesta versão. Atualize o histórico; nenhum arquivo parcial foi salvo.");
    }finally{if(flight.current===controller){flight.current=null;if(!controller.signal.aborted)setBusy(null);}}
  }
  return <section aria-labelledby="project-history-heading" className="mt-5 border-t border-slate-600 pt-4">
    <h3 id="project-history-heading" className="font-semibold">Histórico de {project.name}</h3>
    <p className="text-sm text-slate-300">Somente leitura. Baixe uma mensagem ou até as 25 mais recentes já carregadas neste projeto.</p>
    {state.status==="ready"&&state.items.some(m=>m.bodyKind&&m.version)&&<button type="button" className={secondary}
      disabled={busy!==null} onClick={()=>void exportLoaded()}>{busy==="batch"?"Verificando exportação…":"Baixar mensagens recentes"}</button>}
    {notice&&<p role="status" className="text-amber-300">{notice}</p>}
    {state.status==="loading"&&<p role="status">Carregando histórico…</p>}
    {state.status==="disabled"&&<p role="status">Histórico indisponível para este projeto.</p>}
    {state.status==="unavailable"&&<><p role="status">{state.retryCursor?"Não consegui carregar mensagens anteriores.":"Não consegui consultar o histórico."}</p>
      <button type="button" className={secondary} onClick={()=>load(state.retryCursor??null)}>Tentar histórico de novo</button></>}
    {state.status==="ready"&&!state.items.length&&<p role="status">Nenhuma mensagem disponível neste projeto.</p>}
    {state.nextCursor&&<button type="button" className={secondary} onClick={()=>load(state.nextCursor)}>Carregar mensagens anteriores</button>}
    {!!state.items.length&&<ol className="mt-3 space-y-3">{state.items.map(m=>
      <li key={m.id} className="break-words rounded-lg bg-slate-800 p-3"><span className="font-medium">{m.role==="USER"?"Você":"A.I.O.N."}: </span><span className="whitespace-pre-wrap">{m.text??"Conteúdo privado. Abra para ler."}</span>
      {m.bodyKind&&m.version&&<div className="mt-2 flex flex-wrap gap-2">
        {m.text===null&&<button type="button" className={secondary} disabled={busy!==null} onClick={()=>void access(m,false)}>Abrir texto</button>}
        <button type="button" className={secondary} disabled={busy!==null} onClick={()=>void access(m,true)}>Baixar texto</button>
        {busy===m.id&&<span role="status">Verificando…</span>}
      </div>}
      {open?.id===m.id&&<div className="mt-2 rounded-lg bg-slate-950 p-3">
        <button type="button" className={secondary} onClick={()=>setOpen(undefined)}>Fechar texto</button>
        <pre className="mt-2 whitespace-pre-wrap break-words">{open.text}</pre>
      </div>}
      </li>)}</ol>}
  </section>;
}

const createdProjectSchema=z.object({data:projectSchema.extend({slug:z.string()})});
const slugFromName=(name:string)=>name.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"").slice(0,80).replace(/-+$/g,"");

function ProjectCreate({csrfToken,onCreated,onClose}:{csrfToken:string;onCreated:(project:Project)=>void;onClose:()=>void}){
  const [name,setName]=useState(""),[slug,setSlug]=useState<string|null>(null),[description,setDescription]=useState("");
  const [mode,setMode]=useState<ProjectMode>("PERSONAL");
  const [error,setError]=useState(""),[pending,setPending]=useState(false),[closed,setClosed]=useState(false);
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  const identifier=slug??slugFromName(name);
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(flight.current||closed)return;
    const cleanName=name.trim(),cleanDescription=description.trim();
    if(!cleanName||cleanName.length>120||identifier.length>80||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(identifier)||cleanDescription.length>1000){
      setError("Preencha o nome e use somente letras minúsculas, números e hífens no identificador.");return;
    }
    const controller=new AbortController();flight.current=controller;
    setPending(true);setError("");
    try{
      const res=await fetch("/api/v1/projects",{method:"POST",credentials:"same-origin",cache:"no-store",signal:controller.signal,
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify({name:cleanName,slug:identifier,description:cleanDescription||null,mode})});
      if(controller.signal.aborted)return;
      if(res.status===404){setClosed(true);setError("A criação de projetos não está disponível.");return;}
      if(res.status===401||res.status===403){setClosed(true);setError("Sua sessão não autorizou a criação. Recarregue a página e entre novamente se necessário.");return;}
      if(res.status===409){setError("Esse identificador já está em uso. Confira a lista antes de criar outro projeto.");return;}
      if(res.status===400){setError("Os dados não foram aceitos. Confira os campos.");return;}
      if(res.status!==200)throw Error("CREATION_UNCONFIRMED");
      const created=createdProjectSchema.parse(await res.json()).data;
      if(created.slug!==identifier)throw Error("CREATION_SCOPE_MISMATCH");
      if(!controller.signal.aborted)onCreated(created);
    }catch{
      if(!controller.signal.aborted)setError("Não consegui confirmar a criação. Confira a lista antes de repetir com o mesmo identificador.");
    }finally{
      if(flight.current===controller)flight.current=null;
      if(!controller.signal.aborted)setPending(false);
    }
  }
  const inputClass="block w-full rounded border border-slate-500 bg-slate-900 px-2 py-1 text-white";
  return <form aria-label="Novo projeto" onSubmit={e=>void submit(e)} className="mt-4 space-y-3">
    <label className="block">Nome do projeto<input className={inputClass} required maxLength={120} value={name} disabled={pending||closed} onChange={e=>setName(e.target.value)}/></label>
    <label className="block">Identificador do projeto<input className={inputClass} required maxLength={80} value={identifier} disabled={pending||closed} autoCapitalize="none" onChange={e=>setSlug(e.target.value)}/></label>
    <label className="block">Descrição (opcional)<textarea className={inputClass} maxLength={1000} value={description} disabled={pending||closed} onChange={e=>setDescription(e.target.value)}/></label>
    <label className="block">Modo do projeto<select className={inputClass} value={mode} disabled={pending||closed} onChange={e=>setMode(e.target.value as ProjectMode)}>
      {projectModes.map(m=><option key={m} value={m}>{modeLabels[m]}</option>)}
    </select></label>
    {mode==="PERSONAL"&&<p className="text-sm text-slate-300">Projetos Personal nunca podem ser compartilhados.</p>}
    {error&&<p role="alert" className="text-amber-300">{error}</p>}
    <div className="flex gap-2">
      <button type="submit" disabled={pending||closed} className={secondary}>{pending?"Criando…":"Criar projeto"}</button>
      <button type="button" disabled={pending} className={secondary} onClick={onClose}>Fechar formulário</button>
    </div>
  </form>;
}

type RenameProject=Project&{version:number};
const renameReceipt=z.object({data:projectSchema.extend({version:z.number().int().min(1).max(2147483647)})});

function ProjectRename({project,csrfToken,onObserved,onSaved,onClose}:{
  project:RenameProject;csrfToken:string;onObserved:(project:RenameProject)=>void;
  onSaved:(project:RenameProject)=>void;onClose:()=>void;
}){
  const [name,setName]=useState(project.name),[current,setCurrent]=useState(project);
  const [status,setStatus]=useState<"idle"|"busy"|"refresh"|"closed">("idle");
  const [notice,setNotice]=useState("");
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  async function request(method:"PATCH"|"GET"){
    if(active.current||status==="closed")return;
    const cleaned=name.trim();
    if(method==="PATCH"&&(status==="refresh"||!cleaned||cleaned.length>120||cleaned===current.name||current.version>=2147483647))return;
    const controller=new AbortController();active.current=controller;setStatus("busy");setNotice("");
    try{
      const res=await fetch("/api/v1/projects/"+project.id,{method,credentials:"same-origin",cache:"no-store",signal:controller.signal,
        ...(method==="PATCH"?{headers:{"content-type":"application/json","x-csrf-token":csrfToken},
          body:JSON.stringify({expectedVersion:current.version,fields:{name:cleaned}})}:{})});
      if(controller.signal.aborted)return;
      if([401,403,404].includes(res.status)){setStatus("closed");setNotice("Este projeto não está disponível para edição nesta sessão.");return;}
      if(method==="PATCH"&&res.status===409){setStatus("refresh");setNotice("O projeto mudou. Consulte a versão atual antes de salvar de novo.");return;}
      if(res.status!==200)throw Error("RENAME_UNCONFIRMED");
      const observed=renameReceipt.parse(await res.json()).data;
      if(observed.id!==project.id||observed.version<current.version||
        (method==="PATCH"&&(observed.name!==cleaned||observed.version!==current.version+1)))throw Error("RENAME_SCOPE_MISMATCH");
      if(controller.signal.aborted)return;
      setCurrent(observed);setStatus("idle");
      if(method==="PATCH")onSaved(observed);
      else{onObserved(observed);setNotice("Versão atual consultada. Confira o nome antes de salvar.");}
    }catch{
      if(!controller.signal.aborted){setStatus("refresh");setNotice("Não foi possível confirmar a alteração. Consulte a versão atual antes de continuar.");}
    }finally{if(active.current===controller)active.current=null;}
  }
  return <form aria-label="Renomear projeto" className="mt-4 space-y-2" onSubmit={e=>{e.preventDefault();void request("PATCH");}}>
    <p className="text-sm text-slate-300">Nome atual: {current.name}</p>
    <label className="block">Novo nome do projeto<input className="block w-full rounded border border-slate-500 bg-slate-900 px-2 py-1 text-white"
      required maxLength={120} value={name} disabled={status==="busy"||status==="closed"} onChange={e=>setName(e.target.value)}/></label>
    {notice&&<p role="status" className="text-amber-300">{notice}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="submit" disabled={status!=="idle"||!name.trim()||name.trim()===current.name||current.version>=2147483647} className={secondary}>Salvar novo nome</button>
      {status==="refresh"&&<button type="button" className={secondary} onClick={()=>void request("GET")}>Consultar versão atual</button>}
      <button type="button" disabled={status==="busy"} className={secondary} onClick={onClose}>Cancelar edição</button>
    </div>
  </form>;
}

const archiveReceipt=z.object({data:projectSchema.extend({status:z.literal("ARCHIVED"),version:z.number().int()})});
function ProjectArchive({project,csrfToken,onArchived,onRefresh,onClose}:{
  project:RenameProject;csrfToken:string;onArchived:()=>void;onRefresh:()=>void;onClose:()=>void;
}){
  const active=useRef<AbortController|null>(null);
  const [state,setState]=useState<"confirm"|"pending"|"refresh">("confirm");
  const [notice,setNotice]=useState("");
  useEffect(()=>()=>active.current?.abort(),[]);
  async function archive(){
    if(active.current||state!=="confirm")return;
    const controller=new AbortController();active.current=controller;setState("pending");
    try{
      const res=await fetch("/api/v1/projects/"+project.id,{method:"PATCH",credentials:"same-origin",cache:"no-store",signal:controller.signal,
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify({expectedVersion:project.version,fields:{status:"ARCHIVED"}})});
      if(controller.signal.aborted)return;
      if(res.status===409){
        setState("refresh");setNotice("O projeto mudou. Atualize a lista antes de confirmar de novo.");return;
      }
      if([401,403,404].includes(res.status)){
        setState("refresh");setNotice("Este projeto não está disponível para arquivamento nesta sessão.");return;
      }
      if(res.status!==200)throw Error("ARCHIVE_UNCONFIRMED");
      const archived=archiveReceipt.parse(await res.json()).data;
      if(archived.id!==project.id||archived.version!==project.version+1)throw Error("ARCHIVE_SCOPE_MISMATCH");
      if(!controller.signal.aborted)onArchived();
    }catch{
      if(!controller.signal.aborted){setState("refresh");setNotice("Não consegui confirmar o arquivamento. Atualize a lista antes de tentar de novo.");}
    }finally{if(active.current===controller)active.current=null;}
  }
  return <section aria-labelledby="archive-project-heading" className="mt-4 space-y-2 rounded border border-slate-500 p-3">
    <h3 id="archive-project-heading" className="font-semibold">Arquivar {project.name}?</h3>
    <p className="text-sm text-slate-300">O projeto sai da lista de ativos. Nenhuma mensagem ou dado será apagado.</p>
    {notice&&<p role="status" className="text-amber-300">{notice}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="button" disabled={state==="pending"} className={secondary} onClick={onClose}>Não arquivar</button>
      {state==="refresh"?<button type="button" className={secondary} onClick={onRefresh}>Atualizar lista de projetos</button>:
        <button type="button" disabled={state==="pending"} className={secondary} onClick={()=>void archive()}>{state==="pending"?"Arquivando…":"Confirmar arquivamento"}</button>}
    </div>
  </section>;
}

const shareSchema=z.object({data:z.object({id:z.string().uuid(),projectId:z.string().uuid(),granteeEmail:z.string().nullable(),role:z.literal("VIEWER")})});
const shareListSchema=z.object({data:z.object({items:z.array(z.object({id:z.string().uuid(),granteeEmail:z.string().nullable()}))})});
const sharedWithMeSchema=z.object({data:z.object({items:z.array(z.object({id:z.string().uuid(),name:z.string(),mode:z.enum(projectModes),ownerEmail:z.string().nullable()}))})});

function ProjectShare({project,csrfToken}:{project:Project;csrfToken:string}){
  const [email,setEmail]=useState(""),[shares,setShares]=useState<{id:string;granteeEmail:string|null}[]>([]);
  const [notice,setNotice]=useState(""),[busy,setBusy]=useState(false);
  const personal=project.mode==="PERSONAL";
  useEffect(()=>{
    if(personal)return;
    let live=true;
    void (async()=>{
      try{
        const res=await fetch("/api/v1/projects/"+project.id+"/shares",{credentials:"same-origin",cache:"no-store"});
        if(!res.ok)return;
        const parsed=shareListSchema.parse(await res.json());
        if(live)setShares(parsed.data.items);
      }catch{/* lista de compartilhamentos indisponível */}
    })();
    return ()=>{live=false;};
  },[project.id,personal]);
  async function share(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if(busy||personal)return;
    setBusy(true);setNotice("");
    try{
      const res=await fetch("/api/v1/projects/"+project.id+"/shares",{method:"POST",credentials:"same-origin",cache:"no-store",
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify({email:email.trim()})});
      if(res.status===422){setNotice("Projetos Personal não podem ser compartilhados (ou o e-mail é o seu).");return;}
      if(res.status===404){setNotice("Conta não encontrada para esse e-mail.");return;}
      if(!res.ok)throw Error("SHARE_UNCONFIRMED");
      const created=shareSchema.parse(await res.json()).data;
      setShares(old=>old.some(s=>s.id===created.id)?old:[...old,{id:created.id,granteeEmail:created.granteeEmail}]);
      setEmail("");setNotice("Projeto compartilhado (somente leitura).");
    }catch{setNotice("Não consegui confirmar o compartilhamento.");}
    finally{setBusy(false);}
  }
  async function revoke(id:string){
    try{
      const res=await fetch("/api/v1/projects/"+project.id+"/shares/"+id,{method:"DELETE",credentials:"same-origin",cache:"no-store",
        headers:{"x-csrf-token":csrfToken}});
      if(!res.ok)throw Error("REVOKE_UNCONFIRMED");
      setShares(old=>old.filter(s=>s.id!==id));
    }catch{setNotice("Não consegui confirmar a revogação.");}
  }
  if(personal)return <section aria-label="Compartilhamento" className="mt-5 border-t border-slate-600 pt-4">
    <h3 className="font-semibold">Compartilhamento</h3>
    <p className="text-sm text-slate-300">Projeto Personal: compartilhamento desativado por regra.</p>
  </section>;
  return <section aria-label="Compartilhamento" className="mt-5 border-t border-slate-600 pt-4">
    <h3 className="font-semibold">Compartilhamento</h3>
    <form onSubmit={e=>void share(e)} className="mt-2 flex flex-wrap gap-2">
      <label className="sr-only" htmlFor={"share-email-"+project.id}>E-mail de quem recebe acesso de leitura</label>
      <input id={"share-email-"+project.id} type="email" required value={email} disabled={busy} onChange={e=>setEmail(e.target.value)}
        placeholder="email@exemplo.com" className="rounded border border-slate-500 bg-slate-900 px-2 py-1 text-white"/>
      <button type="submit" className={secondary} disabled={busy||!email.trim()}>Compartilhar (leitura)</button>
    </form>
    {notice&&<p role="status" className="mt-2 text-sm text-amber-300">{notice}</p>}
    {!!shares.length&&<ul className="mt-2 space-y-1">{shares.map(s=><li key={s.id} className="flex items-center gap-2 text-sm">
      <span>{s.granteeEmail??"conta"}</span>
      <button type="button" className={secondary} onClick={()=>void revoke(s.id)}>Revogar</button>
    </li>)}</ul>}
  </section>;
}

function SharedWithMe(){
  const [items,setItems]=useState<{id:string;name:string;mode:ProjectMode;ownerEmail:string|null}[]>([]);
  useEffect(()=>{
    let live=true;
    void (async()=>{
      try{
        const res=await fetch("/api/v1/projects/shared-with-me",{credentials:"same-origin",cache:"no-store"});
        if(!res.ok)return;
        const parsed=sharedWithMeSchema.parse(await res.json());
        if(live)setItems(parsed.data.items);
      }catch{/* compartilhados indisponíveis */}
    })();
    return ()=>{live=false;};
  },[]);
  if(!items.length)return null;
  return <section aria-label="Compartilhados comigo" className="mt-5 border-t border-slate-600 pt-4">
    <h3 className="font-semibold">Compartilhados comigo</h3>
    <ul className="mt-2 space-y-1">{items.map(p=><li key={p.id} className="text-sm">{p.name} · {modeLabels[p.mode]} · de {p.ownerEmail??"outra conta"} (somente leitura)</li>)}</ul>
  </section>;
}

export function ProjectsPane({csrfToken,userId,preferredName,locale,projectId,openProject,onUpdateBlockedChange}:{
  csrfToken:string;userId?:string;preferredName?:string;locale?:string;projectId:string|null;
  openProject:(id:string|null,replace?:boolean)=>void;onUpdateBlockedChange?:(blocked:boolean)=>void
}){
  const [modeFilter,setModeFilter]=useState<ProjectMode|"">("");
  const {state,load}=usePage("/api/v1/projects?status=ACTIVE&limit=30"+(modeFilter?"&mode="+modeFilter:""),parseProjects);
  const [creating,setCreating]=useState(false);
  const [archiveNotice,setArchiveNotice]=useState("");
  return <section aria-labelledby="projects-heading" className="w-full rounded-lg border border-slate-600 p-4 text-left">
    <h2 id="projects-heading" className="text-lg font-semibold">Projetos</h2>
    {state.status==="loading"&&<p role="status">Carregando projetos…</p>}
    {state.status==="disabled"&&<p role="status">Projetos ainda não estão disponíveis.</p>}
    {state.status==="unavailable"&&<><p role="status">Não consegui consultar seus projetos.</p><button type="button" className={secondary} onClick={()=>load(null)}>Tentar projetos de novo</button></>}
    {state.status==="ready"&&!state.items.length&&<p role="status">Nenhum projeto ativo nesta lista.</p>}
    {archiveNotice&&<p role="status">{archiveNotice}</p>}
    {state.status==="ready"&&!creating&&!projectId&&<button type="button" className={secondary} onClick={()=>setCreating(true)}>Novo projeto</button>}
    {creating&&!projectId&&(state.status==="ready"||state.status==="loading")&&<ProjectCreate csrfToken={csrfToken}
      onClose={()=>{setCreating(false);load(null);}}
      onCreated={project=>{setCreating(false);openProject(project.id);load(null);}}/>}
    <label className="mt-3 block">Filtrar por modo<select aria-label="Filtrar projetos por modo" className="ml-2 rounded border border-slate-500 bg-slate-900 px-2 py-1 text-white" value={modeFilter} onChange={e=>setModeFilter(e.target.value as ProjectMode|"")}>
      <option value="">Todos</option>
      {projectModes.map(m=><option key={m} value={m}>{modeLabels[m]}</option>)}
    </select></label>
    {!!state.items.length&&<ul className="mt-3 flex flex-wrap gap-2">{state.items.map(p=>
      <li key={p.id}><button type="button" aria-pressed={projectId===p.id} className={secondary} onClick={()=>{setCreating(false);setArchiveNotice("");openProject(p.id);}}>{p.name}{p.mode?` · ${modeLabels[p.mode]}`:""}</button></li>)}</ul>}
    {state.nextCursor&&<button type="button" className={secondary} onClick={()=>load(state.nextCursor)}>Carregar mais projetos</button>}
    {projectId&&<ProjectWorkspace key={projectId} id={projectId} csrfToken={csrfToken} userId={userId} preferredName={preferredName} locale={locale}
      onUpdateBlockedChange={onUpdateBlockedChange} onClose={()=>openProject(null)}
      onChanged={()=>load(null)} onArchived={()=>{setArchiveNotice("Projeto arquivado.");openProject(null,true);load(null);}}/>}
    <SharedWithMe/>
  </section>;
}

const projectDetailSchema=z.object({data:projectSchema.extend({status:z.enum(["ACTIVE","ARCHIVED"])})});
function ProjectWorkspace({id,csrfToken,userId,preferredName,locale,onUpdateBlockedChange,onClose,onChanged,onArchived}:{
  id:string;csrfToken:string;userId?:string;preferredName?:string;locale?:string;
  onUpdateBlockedChange?:(blocked:boolean)=>void;onClose:()=>void;onChanged:()=>void;onArchived:()=>void
}){
  const [state,setState]=useState<{kind:"loading"|"denied"|"error"}|{kind:"ready";project:Project}>({kind:"loading"});
  const [revision,setRevision]=useState(0);
  const [action,setAction]=useState<"rename"|"archive"|null>(null);
  const retry=()=>{setAction(null);setState({kind:"loading"});setRevision(n=>n+1);};
  useEffect(()=>{
    const controller=new AbortController();
    void (async()=>{
      try{
        const res=await fetch("/api/v1/projects/"+id,{credentials:"same-origin",cache:"no-store",signal:controller.signal});
        if(controller.signal.aborted)return;
        if(res.status===401||res.status===403||res.status===404){setState({kind:"denied"});return;}
        if(!res.ok)throw Error("PROJECT_UNAVAILABLE");
        const {data}=projectDetailSchema.parse(await res.json());
        if(data.id!==id)throw Error("PROJECT_SCOPE_MISMATCH");
        if(controller.signal.aborted)return;
        if(data.status!=="ACTIVE"){setState({kind:"denied"});return;}
        setState({kind:"ready",project:{...data,status:"ACTIVE"}});
      }catch{
        if(!controller.signal.aborted)setState({kind:"error"});
      }
    })();
    return ()=>controller.abort();
  },[id,revision]);
  return <section aria-label="Workspace do projeto" className="mt-5 border-t border-slate-600 pt-4">
    <button type="button" className={secondary} onClick={onClose}>Voltar à lista de projetos</button>
    {state.kind==="loading"&&<p role="status">Abrindo projeto…</p>}
    {state.kind==="denied"&&<p role="status">Projeto indisponível nesta sessão.</p>}
    {state.kind==="error"&&<><p role="status">Não consegui confirmar o acesso ao projeto.</p><button type="button" className={secondary} onClick={retry}>Tentar abrir de novo</button></>}
    {state.kind==="ready"&&(()=>{
      const project=state.project;
      const canEdit=project.version!==undefined&&project.version<2147483647;
      return <>
        <h3 className="mt-3 break-words text-lg font-semibold">{project.name}</h3>
        {project.description&&<p className="break-words">{project.description}</p>}
        {canEdit&&!action&&<>
          <button type="button" className={secondary} onClick={()=>setAction("rename")}>Renomear projeto selecionado</button>
          <button type="button" className={secondary} onClick={()=>setAction("archive")}>Arquivar projeto selecionado</button>
        </>}
        {action==="rename"&&project.version!==undefined&&<ProjectRename project={{...project,version:project.version}} csrfToken={csrfToken}
          onClose={()=>setAction(null)} onObserved={p=>{if(p.id===id)setState({kind:"ready",project:p});}}
          onSaved={p=>{if(p.id===id)setState({kind:"ready",project:p});setAction(null);onChanged();}}/>}
        {action==="archive"&&project.version!==undefined&&<ProjectArchive project={{...project,version:project.version}} csrfToken={csrfToken}
          onClose={()=>setAction(null)} onRefresh={retry} onArchived={onArchived}/>}
        <ProjectHistory project={project}/>
        {userId&&<details className="mt-5 border-t border-slate-600 pt-4"><summary>Chat de {project.name}</summary>
          <PersistentChat userId={userId} projectId={id} csrfToken={csrfToken} preferredName={preferredName} locale={locale} onUpdateBlockedChange={onUpdateBlockedChange}/></details>}
        <ProjectMemories projectId={id} csrfToken={csrfToken}/>
        <ProjectShare project={project} csrfToken={csrfToken}/>
      </>;
    })()}
  </section>;
}

function PersonalMemoryDownload({csrfToken}:{csrfToken:string}){
  const [state,setState]=useState<"ready"|"working"|"reauth"|"unavailable"|"downloaded">("ready");
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  async function download(format:"json"|"jsonl"){
    if(flight.current)return;
    const controller=new AbortController();
    flight.current=controller;setState("working");
    try{
      const response=await fetch("/api/v1/memory/export?format="+format,{method:"POST",credentials:"same-origin",cache:"no-store",
        headers:{"x-csrf-token":csrfToken},signal:controller.signal});
      if(controller.signal.aborted)return;
      if(!response.ok){
        const error=await response.json().catch(()=>null) as {error?:{code?:string}}|null;
        if(controller.signal.aborted)return;
        setState(error?.error?.code==="REAUTH_REQUIRED"?"reauth":"unavailable");
        return;
      }
      const digestHeader=response.headers.get("content-digest")??"";
      if(!/^sha-256=:[A-Za-z0-9+/]{43}=:$/.test(digestHeader)||
        response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()!==(format==="jsonl"?"application/x-ndjson":"application/json")){
        setState("unavailable");return;
      }
      const cap=1_048_576;
      const length=response.headers.get("content-length");
      if((length!==null&&(!/^\d+$/.test(length)||Number(length)>cap))||!response.body){
        await response.body?.cancel().catch(()=>{});
        if(!controller.signal.aborted)setState("unavailable");
        return;
      }
      const reader=response.body.getReader();
      const chunks:ArrayBuffer[]=[];
      let total=0;
      try{
        while(true){
          const {done,value}=await reader.read();
          if(done)break;
          if(total+value.byteLength>cap){
            await reader.cancel().catch(()=>{});
            if(!controller.signal.aborted)setState("unavailable");
            return;
          }
          total+=value.byteLength;
          const copy=new Uint8Array(value.byteLength);
          copy.set(value);
          chunks.push(copy.buffer);
        }
      }finally{reader.releaseLock();}
      if(controller.signal.aborted)return;
      if(total===0){setState("unavailable");return;}
      const snapshot=new Blob(chunks,{type:format==="jsonl"?"application/x-ndjson":"application/json"});
      const digest=await globalThis.crypto.subtle.digest("SHA-256",await snapshot.arrayBuffer());
      if(controller.signal.aborted)return;
      const exact=btoa(String.fromCharCode(...new Uint8Array(digest)));
      if(digestHeader!=="sha-256=:"+exact+":"){setState("unavailable");return;}
      const objectUrl=URL.createObjectURL(snapshot);
      try{
        const a=document.createElement("a");
        a.href=objectUrl;a.download="aion-memorias-pessoais."+format;
        document.body.appendChild(a);
        try{a.click();}finally{a.remove();}
      }finally{window.setTimeout(()=>URL.revokeObjectURL(objectUrl),1000);}
      setState("downloaded");
    }catch{if(!controller.signal.aborted)setState("unavailable");}
    finally{if(flight.current===controller)flight.current=null;}
  }
  return <section className="mb-4">
    <div className="flex gap-4">
      <button type="button" disabled={state==="working"} onClick={()=>void download("json")}>Baixar memórias (JSON)</button>
      <button type="button" disabled={state==="working"} onClick={()=>void download("jsonl")}>Baixar memórias (JSONL)</button>
    </div>
    <p className="text-sm text-slate-400">Até 50 memórias ativas do chat principal. Não inclui dados sensíveis nem é um backup completo.</p>
    {state==="reauth"&&<a className="underline" href="/api/auth/google/start?return=%2F">Confirme o login e volte a Memória para baixar.</a>}
    {state==="unavailable"&&<p role="status">A exportação não está disponível agora.</p>}
    {state==="downloaded"&&<p role="status">Download solicitado ao navegador.</p>}
  </section>;
}

export function MemoryDesk({csrfToken}:{csrfToken:string}){
  const {state,load}=usePage("/api/v1/projects?status=ACTIVE&limit=30",parseProjects);
  const [id,select]=useState("");
  return <section>
    <PersonalMemoryPanel csrfToken={csrfToken}/>
    <PersonalMemoryDownload csrfToken={csrfToken}/>
    <label>Projeto
      <select className="block mt-3 w-full rounded-lg bg-slate-900 p-3" value={id} onChange={e=>select(e.target.value)}>
        <option value="">Escolha um projeto</option>
        {state.items.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </label>
    {state.status==="loading"&&<p>Consultando projetos…</p>}
    {state.status==="disabled"&&<p>Projetos indisponíveis.</p>}
    {state.status==="unavailable"&&<button onClick={()=>{select("");load(null)}}>Tentar novamente</button>}
    {state.status==="ready"&&!state.items.length&&<p>Crie um projeto para começar.</p>}
    {state.status==="ready"&&state.nextCursor&&<button onClick={()=>load(state.nextCursor)}>Mais projetos</button>}
    {id&&state.items.some(p=>p.id===id)&&<ProjectMemories key={id} projectId={id} csrfToken={csrfToken}/>}
  </section>
}
