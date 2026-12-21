import {GitHubMainCommit} from "./GitHubMainCommit.js";
import {parseMainCommitProposal} from "../../shared/contracts/github-main-chat.js";
import {mergeOfflineIntoComposer} from "./device-draft.js";
import {ReadSource} from "./ReadSource";
import {readInput,readSelection,type Selection} from "../../shared/contracts/chat-source";
import {CHAT_PROVIDER_LEVELS,parseChatProvider,parseChatModelMode,type ChatProvider,type ChatModelMode} from "../../shared/contracts/chat-model-selection.js";
import {ChatExport} from "./ChatExport.js";
import {canonicalChatAttachmentIds,maxChatReferenceBytes,maxChatReferenceFiles} from "../../shared/contracts/chat-text-sources.js";
import {publicPageFromMessage} from "../../shared/contracts/public-page.js";
import {chatRepositoryRead} from "../../shared/contracts/github-audit.js";
import {Avatar,Icon} from "../../Visual.js";
import {AionOrb,type AionVisualState} from "../design-system/AionOrb.js";
import { useCallback,useEffect,useId,useLayoutEffect,useRef,useState,type FormEvent,type MouseEvent } from "react";
import {ChatRunnerControl} from "./ChatRunnerControl.js";
import type {UserSettings} from "../settings/settings-client.js";
import {PrivateUploads,type ComposerFile} from "./PrivateUploads.js";
import {chatScrollAfterUpdate,isChatNearBottom} from "./chat-scroll-policy.js";
import {chatTaskReasonText, chatStopCommand,latestChatRequest,mobileChatStatus,specificChatStopSeq} from "./message-presentation.js";
import {heldReceiptNotice} from "./held-receipt-notice.js";
import {acceptedQueueNotice, preserveHistorySnapshot} from "./accepted-queue-notice.js";
import {buildGreeting,markGreetingShown,shouldShowGreeting} from "./greeting.js";
import {useNarration} from "../voice/use-narration.js";
import {appendTranscript,createSpeechSession,isSpeechRecognitionSupported,type SpeechSession} from "../voice/speech-recognition.js";
const taskStatusLabels:Readonly<Record<string,string>>={
  RECEIVED:"Mensagem recebida",QUEUED:"Na fila",RUNNING:"Em execução",STREAMING:"Resposta em trechos",
  RECONCILING:"Conferindo execução anterior",WAITING_BUDGET:"Aguardando orçamento",WAITING_APPROVAL:"Aguardando aprovação",
  WAITING_EXTERNAL:"Aguardando serviço externo",COMPLETED:"Concluída",COMPLETE:"Resposta registrada",
  PARTIAL:"Resultado parcial",BLOCKED:"Bloqueada",FAILED:"Falhou",ERROR:"Indisponível",
  CANCELLED:"Interrompida",PAUSED:"Pausada"
};
type Message={planVersion?:number;toolIds?:string[];searchStatus?:string;documentMission?:boolean;chatTaskId?:string|null;chatStopRequested?:boolean;id:string;seq:number;version:number;role:string;status:string;preview:string|null;contentText:string|null;contentDeferred:boolean;generationId?:string|null;taskStatus?:string|null;taskReason?:string|null;revisionOfId?:string|null;superseded?:boolean;replyToId?:string|null;createdAt?:string|null};
const stopEligibleStatuses=new Set(["QUEUED","RUNNING","RECONCILING","WAITING_BUDGET","PAUSED"]);
function canStopChat(m:Message){
  return m.role==="USER"&&!!m.chatTaskId&&!m.chatStopRequested&&!m.superseded&&stopEligibleStatuses.has(m.taskStatus??"");
}
const messageClock=new Intl.DateTimeFormat("pt-BR",{hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const messageDateTime=new Intl.DateTimeFormat("pt-BR",{dateStyle:"short",timeStyle:"short"});
function MessageTime({createdAt}:{createdAt?:string|null}){
  // Use only UTC timestamps recorded by the server (never event or client time).
  if(typeof createdAt!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(createdAt))return null;
  const instant=new Date(createdAt);
  if(!Number.isFinite(instant.getTime())||instant.toISOString()!==createdAt)return null;
  const fullLabel=messageDateTime.format(instant);
  return <time className="block text-xs tabular-nums text-slate-400" dateTime={createdAt}
    title={fullLabel} aria-label={"Mensagem registrada em "+fullLabel}>{messageClock.format(instant)}</time>;
}
// Mirror the server projection for previously loaded messages: a revision
// changes its predecessor even though only the new row may emit an event.
function mergeHistory(current:Message[],incoming:Message[],acceptEqualVersion:boolean):Message[]{
  const byId=new Map(current.map(message=>[message.id,message]));
  for(const message of incoming){
    const prior=byId.get(message.id);
    if(!prior||message.version>prior.version||(acceptEqualVersion&&message.version===prior.version))byId.set(message.id,message);
  }
  const revised=new Set<string>(),revisedPrompts=new Set<string>();
  for(const message of byId.values())if(message.revisionOfId){
    revised.add(message.revisionOfId);
    if(message.role==="USER")revisedPrompts.add(message.revisionOfId);
  }
  return [...byId.values()].map(message=>
    !message.superseded&&(revised.has(message.id)||(!!message.replyToId&&revisedPrompts.has(message.replyToId)))
      ?{...message,superseded:true}:message).sort((a,b)=>a.seq-b.seq);
}
type History={conversationId:string|null;eventAfter?:number;accountResetAfter?:number;messages:Message[];nextCursor:string|null;admissionEnabled:boolean;admissionState?:string;admissionDiagnostic?:string;canActivateDispatch?:boolean;storedTextEnabled?:boolean;publicPageEnabled?:boolean;privateUploadsEnabled?:boolean;composerFilesEnabled?:boolean;manualModelModes?:ChatModelMode[]};
type ChatReplayCursor={id:string;after:number};
type ChatReplayPage={after:number;hasMore:boolean;messages:Message[]};
const runtimeIssueText:ReadonlyMap<string,string>=new Map([
  ["ENVIRONMENT","Este ambiente não está configurado para enviar mensagens."],
  ["GATEWAY_CREDENTIAL","O servidor não recebeu a credencial do AI Gateway."],
  ["GATEWAY_ROUTE","O endereço do AI Gateway não passou na verificação."],
  ["ASYNC_QUEUE","O servidor não recebeu a conexão com a fila da Netlify."],
  ["CHAT_TRANSPORT_CONFIG","A seleção do transporte do chat é inválida."],
  ["NATIVE_CHAT_RECOVERY","O chat precisa do worker nativo ativo, com a chave interna e a recuperação configuradas."],
  ["MODEL_SELECTION","O modelo de conversa não está configurado neste ambiente."],
  ["PRICE_CONFIGURATION","A configuração de preços ou limites do modelo está incompleta."],
  ["ACCOUNT_CONTROL_READ","O servidor não conseguiu consultar o estado de execução da conta."],
]);
const requestIdUnavailable="Não consegui criar um identificador seguro. Abra o A.I.O.N. em um navegador atualizado e tente de novo.";
function secureRequestId():string|null{
  const source=globalThis.crypto;
  try{if(typeof source?.randomUUID==="function")return source.randomUUID();}catch{/* try browser CSPRNG below */}
  try{
    if(typeof source?.getRandomValues!=="function")return null;
    const bytes=source.getRandomValues(new Uint8Array(16));
    bytes[6]=(bytes[6]!&0x0f)|0x40;
    bytes[8]=(bytes[8]!&0x3f)|0x80;
    const hex=Array.from(bytes,byte=>byte.toString(16).padStart(2,"0")).join("");
    return hex.slice(0,8)+"-"+hex.slice(8,12)+"-"+hex.slice(12,16)+"-"+hex.slice(16,20)+"-"+hex.slice(20);
  }catch{return null;}
}
type Pending={source?:Selection;clientMessageId:string;text:string;pageSource?:string;attachmentIds?:string[];modelMode?:ChatModelMode};
const outboxLimit=4;
function readPending(key:string):Pending[]{
  try{
    const raw=sessionStorage.getItem(key);
    if(!raw||raw.length>100_000)return [];
    const stored:unknown=JSON.parse(raw);
    const rows=Array.isArray(stored)?stored:[stored];
    const unique=new Map<string,Pending>();
    for(const row of rows.slice(0,outboxLimit)){
      if(row&&typeof row.clientMessageId==="string"&&/^[0-9a-f-]{36}$/i.test(row.clientMessageId)&&
        typeof row.text==="string"&&row.text.trim()&&new TextEncoder().encode(JSON.stringify({clientMessageId:row.clientMessageId,text:row.text})).byteLength<=24000){
        const source=row.source===undefined?undefined:readSelection.safeParse(row.source);
        if(source&&!source.success)continue;
        const pageSource=typeof row.pageSource==="string"&&publicPageFromMessage(row.text)===row.pageSource?row.pageSource:undefined;
        const attachmentIds=row.attachmentIds===undefined?[]:canonicalChatAttachmentIds(row.attachmentIds);
        const mode=parseChatModelMode(row.modelMode);
        if(attachmentIds&&(row.modelMode===undefined||mode))unique.set(row.clientMessageId,{...(source?{source:source.data}:{}),clientMessageId:row.clientMessageId,text:row.text,...(mode?{modelMode:mode}:{}),
          ...(attachmentIds.length?{attachmentIds}:pageSource?{pageSource}:{})});
      }
    }
    return [...unique.values()];
  }catch{return [];}
}
async function api<T>(path:string,init?:RequestInit,classifyFetchNetworkFailure=false):Promise<T>{
  const controller=new AbortController();
  const upstream=init?.signal;
  const abort=()=>controller.abort();
  if(upstream?.aborted)abort();else upstream?.addEventListener("abort",abort,{once:true});
  const timer=window.setTimeout(abort,init?.method&&init.method!=="GET"?20000:12000);
  try{
    const res=await fetch(path,{credentials:"same-origin",cache:"no-store",...init,signal:controller.signal}).catch(error=>{
      // Tag only a rejection from fetch itself, not JSON parsing or history projection.
      if(classifyFetchNetworkFailure&&error instanceof TypeError)throw Error("BROWSER_NETWORK_FAILURE");
      throw error;
    });
    const body=await res.json() as {data?:T;error?:{code?:string}};
    if(!res.ok||body.data===undefined)throw Error(body.error?.code??"REQUEST_UNAVAILABLE");
    return body.data;
  }catch(error){if(controller.signal.aborted)throw Error("BROWSER_REQUEST_TIMEOUT");throw error;}
  finally{window.clearTimeout(timer);upstream?.removeEventListener("abort",abort);}
}
export function PersistentChat({active=true,runnerSettings,home=0,navigate,userId,csrfToken,preferredName,locale,exportEnabled,mission,projectId,onUpdateBlockedChange,localDraftOffer,discardLocalDraft}:{localDraftOffer?:string;discardLocalDraft?:()=>void;active?:boolean;runnerSettings?:UserSettings|null;home?:number;navigate?:(page:"missions"|"projects"|"routines"|"library"|"memory"|"settings")=>void;onUpdateBlockedChange?:(blocked:boolean)=>void;projectId?:string;mission?:{name:string;status:string;progress?:number;done?:number;total?:number;running?:number;waiting?:number;open:()=>void};searchEnabled?:boolean;exportEnabled?:boolean;userId:string;csrfToken:string;preferredName?:string;locale?:string}){
  const chatFormId=useId();
  const messageFieldId=chatFormId+"-message",draftStatusId=chatFormId+"-status",editFieldId=chatFormId+"-edit";
  const storageKey="aion.pending."+userId+(projectId?"."+projectId:"");
  const scoped=useCallback((path:string)=>projectId?path+(path.includes("?")?"&":"?")+"projectId="+encodeURIComponent(projectId):path,[projectId]);
  const [outbox,setOutbox]=useState<Pending[]>(()=>readPending(storageKey));
  const pending=useRef(outbox);
  function saveOutbox(next:Pending[]){
    pending.current=next;
    setOutbox(next);
    try{if(next.length)sessionStorage.setItem(storageKey,JSON.stringify(next));else sessionStorage.removeItem(storageKey);}
    catch{/* retain same-tab in-memory receipts */}
  }
  const reauthDraftKey=storageKey+".reauth";
  const tabDraftKey=storageKey+".draft";
  const [sourceKey,setSourceKey]=useState(0);
  const [draft,setDraft]=useState(()=>{
    try{return sessionStorage.getItem(reauthDraftKey)??sessionStorage.getItem(tabDraftKey)??"";}catch{return "";}
  });
  useEffect(()=>{try{sessionStorage.removeItem(reauthDraftKey);}catch{/* this tab may not permit storage */}},[reauthDraftKey]);
  useEffect(()=>{
    try{
      if(draft&&new TextEncoder().encode(draft).byteLength<=24000)sessionStorage.setItem(tabDraftKey,draft);
      else sessionStorage.removeItem(tabDraftKey);
    }catch{/* text remains editable even if storage fails */}
  },[draft,tabDraftKey]);
  const [messages,setMessages]=useState<Message[]>([]);
  const [segments,setSegments]=useState<Record<string,{generationId:string;text:string;after:number;hasMore:boolean;version:number}>>({});
  const [deferredFiles,setDeferredFiles]=useState<Record<string,{version:number;url:string}>>({});
  const [readFailures,setReadFailures]=useState<Record<string,number>>({});
  const reading=useRef(new Set<string>());
  const autoReadKeys=useRef(new Set<string>());
  const [cursor,setCursor]=useState<string|null>(null);
  const [publicPageEnabled,setPublicPageEnabled]=useState(false);
  const [manualModes,setManualModes]=useState<ChatModelMode[]|null>(null);
  const [providerChoice,setProviderChoice]=useState<ChatProvider|null>(null);
  const [modelMode,setModelMode]=useState<ChatModelMode|null>(null);
  const needsModel=manualModes!==null&&(!modelMode||!manualModes.includes(modelMode));
  const [composerFilesEnabled,setComposerFilesEnabled]=useState(false);
  const [privateUploadsEnabled,setPrivateUploadsEnabled]=useState(false);
  const [composerFiles,setComposerFiles]=useState<ComposerFile[]>([]);
  const [fileTransferBusy,setFileTransferBusy]=useState(false);
  const [enabled,setEnabled]=useState(false),[storedEnabled,setStoredEnabled]=useState(false);
  const [admission,setAdmission]=useState<{state?:string;diagnostic?:string;canActivate?:boolean}>({});
  const activationId=useRef<string|null>(null);
  const [busy,setBusy]=useState(false);
  const [edit,setEdit]=useState<{id:string;version:number;text:string}|null>(null);
  const revisionIds=useRef(new Map<string,string>());
  const [proposal,setProposal]=useState<Record<string,string>>({});
  const proposing=useRef(new Set<string>());
  async function proposeMemory(m:Message){
    if(projectId||m.role!=="USER"||m.superseded||!m.contentText||proposing.current.has(m.id))return;
    if(!window.confirm("Enviar esta mensagem inteira para revisão em Memória? Não inclua segredos nem dados sensíveis."))return;
    proposing.current.add(m.id);
    const update=(value:string)=>setProposal(old=>({...old,[m.id]:value}));
    update("Criando proposta…");
    try{
      const r=await fetch("/api/v1/memory/propose",{method:"POST",cache:"no-store",
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify({category:"PERSONAL",type:"FACT",sourceMessageId:m.id,content:m.contentText})});
      if(!r.ok)throw Error();
      update("Proposta criada. Confirme na tela Memória.");
    }catch{update("Proposta não confirmada. Confira a tela Memória antes de repetir.");}
  }
  const [error,setError]=useState("");
  const [reauthRequired,setReauthRequired]=useState(false);
  const [greetingVisible]=useState(()=>{try{return shouldShowGreeting(sessionStorage,userId);}catch{return true;}});
  useEffect(()=>{if(greetingVisible){try{markGreetingShown(sessionStorage,userId);}catch{/* sessionStorage indisponível: a saudação pode reaparecer, sem quebrar o chat */}}},[greetingVisible,userId]);
  const {state:narration, stop:stopNarration, toggle:toggleNarration, next:nextNarration,audioRef:narrationAudioRef}=useNarration({userId,projectId,csrfToken});
  // Replay, revision, reset and logout may replace an item without unmounting
  // the chat. Stop stale audio and never label a newer version as playing.
  useEffect(()=>{
    if(narration&&(reauthRequired||!messages.some(m=>m.id===narration.id&&m.version===narration.version&&m.status==="COMPLETE"&&!m.superseded)))stopNarration();
  },[messages,narration,reauthRequired,stopNarration]);
  const [listening,setListening]=useState(false);
  const speechSession=useRef<SpeechSession|null>(null);
  const sttSupported=isSpeechRecognitionSupported();
  const [historyStatus,setHistoryStatus]=useState<"loading"|"ready"|"unavailable">("loading");
  const latestHistory=useRef(0);
  const snapshotEpoch=useRef(0);
  const accountResetAfter=useRef(0);
  const replay=useRef<ChatReplayCursor|null>(null);
  const lastSnapshotAt=useRef(0);
  const flight=useRef(false);
  const storedIds=useRef(new Map<string,string>());
  const mounted=useRef(false);
  const viewport=useRef<HTMLElement>(null);
  const refreshInFlight=useRef(false);
  const lastRefreshAt=useRef(0);
  const refreshProgress=useRef(0);
  const lockPrivateChat=useCallback(()=>{
    snapshotEpoch.current++;
    latestHistory.current++;
    autoReadKeys.current.clear();
    replay.current=null;
    setCursor(null);
    setMessages([]);
    setComposerFiles([]);setComposerFilesEnabled(false);setPrivateUploadsEnabled(false);setClipOpen(false);
    setSegments({});setDeferredFiles({});setReadFailures({});
    setEdit(null);
    stopNarration();
    speechSession.current?.stop();
    setListening(false);
    setEnabled(false);
    setStoredEnabled(false);
    setHistoryStatus("unavailable");
    setReauthRequired(true);
  },[stopNarration]);
  const load=useCallback(async(older?:string,background=false,resync=false,
    options?:{preserveSnapshotOnTransientFailure?:boolean})=>{
    const sequence=older?null:++latestHistory.current;
    const epoch=snapshotEpoch.current;
    try{
      const data=await api<History>(scoped("/api/v1/chat/messages"+(older?"?cursor="+encodeURIComponent(older):"")),
        undefined,options?.preserveSnapshotOnTransientFailure===true);
      if(!mounted.current||snapshotEpoch.current!==epoch||(sequence!==null&&sequence!==latestHistory.current))return;
      const resetChanged=!projectId&&sequence!==null&&(data.accountResetAfter??0)>accountResetAfter.current;
      if(resetChanged){accountResetAfter.current=data.accountResetAfter!;setResetArmed(false);}
      if(resync||resetChanged)snapshotEpoch.current++;
      setMessages(current=>mergeHistory(resync||resetChanged?[]:current,data.messages,sequence!==null));
      if(older||resync||resetChanged||messages.length===0)setCursor(data.nextCursor);
      if(sequence!==null){
        lastSnapshotAt.current=Date.now();
        if(!data.conversationId)replay.current=null;
        else if(Number.isSafeInteger(data.eventAfter)&&(resync||resetChanged||replay.current?.id!==data.conversationId))replay.current={id:data.conversationId,after:data.eventAfter!};
      }
      if(sequence!==null){setEnabled(data.admissionEnabled);setAdmission({state:data.admissionState,diagnostic:data.admissionDiagnostic,canActivate:data.canActivateDispatch});setStoredEnabled(Boolean(data.storedTextEnabled));setPublicPageEnabled(data.publicPageEnabled===true);setComposerFilesEnabled(data.composerFilesEnabled===true);setPrivateUploadsEnabled(data.privateUploadsEnabled??Boolean(data.composerFilesEnabled||data.storedTextEnabled));setManualModes(Array.isArray(data.manualModelModes)?data.manualModelModes.map(parseChatModelMode).filter((m):m is ChatModelMode=>m!==null):null);setHistoryStatus("ready");setReauthRequired(false);}
      if(!background)setError("");
    }catch(e){
      if(!mounted.current||snapshotEpoch.current!==epoch||(sequence!==null&&sequence!==latestHistory.current))return;
      if(e instanceof Error&&e.message==="UNAUTHENTICATED")lockPrivateChat();
      else if(sequence!==null&&!preserveHistorySnapshot(e,options)){setEnabled(false);setStoredEnabled(false);setHistoryStatus("unavailable");}
      throw e;
    }
  },[messages.length,scoped,lockPrivateChat]);
  const initial=useRef(load);initial.current=load;
  const refreshRecent=useCallback(async()=>{
    if(!replay.current){await initial.current(undefined,true);return;}
    const generation=latestHistory.current;
    // Drain a bounded number of pages per refresh. Unread events remain behind the cursor.
    for(let n=0;n<4;n++){
      const anchor:ChatReplayCursor|null=replay.current;
      if(!anchor||!mounted.current||latestHistory.current!==generation||flight.current)return;
      try{
        const params=new URLSearchParams({conversationId:anchor.id,after:String(anchor.after),limit:"25",projection:"1"});
        const page:ChatReplayPage=await api<ChatReplayPage>(scoped("/api/v1/chat/events?"+params));
        if(!mounted.current||latestHistory.current!==generation||replay.current!==anchor||flight.current)return;
        if(!Number.isSafeInteger(page.after)||page.after<anchor.after||!Array.isArray(page.messages))return;
        if(page.messages.length)refreshProgress.current++;
        setMessages(current=>mergeHistory(current,page.messages,true));
        replay.current={id:anchor.id,after:page.after};
        if(!page.hasMore||page.after===anchor.after)break;
      }catch(error){
        if(mounted.current&&latestHistory.current===generation&&replay.current===anchor){
          if(error instanceof Error&&error.message==="UNAUTHENTICATED")lockPrivateChat();
          else if(error instanceof Error&&(error.message==="RESYNC"||error.message==="NOT_FOUND")){
            await initial.current(undefined,true,true);
          }else if(Date.now()-lastSnapshotAt.current>=60000){
            await initial.current(undefined,true);
          }
        }
        return;
      }
    }
    // Recheck admission, which can change without producing a chat event.
    if(Date.now()-lastSnapshotAt.current>=60000)await initial.current(undefined,true);
  },[scoped,lockPrivateChat]);
  useEffect(()=>{mounted.current=true;void initial.current().catch(()=>{});return()=>{mounted.current=false;};},[]);
  const [lastInteractiveAcceptance,setLastInteractiveAcceptance]=useState(0);
  const queueNotice=acceptedQueueNotice(messages);
  const checkingReceiptIds=new Set(messages.filter(m=>m.role==="USER"&&m.taskStatus==="RECONCILING").map(m=>m.id));
  const actionableWait=messages.some(m=>m.role==="USER"&&["QUEUED","RUNNING","RETRY_SCHEDULED"].includes(m.taskStatus??""));
  const outstanding=messages.some(m=>m.role==="USER"&&["QUEUED","RUNNING","RECONCILING","RETRY_SCHEDULED"].includes(m.taskStatus??""));
  const [checkingQueue,setCheckingQueue]=useState(false);
  const [resetArmed,setResetArmed]=useState(false);
  const [queueCheckError,setQueueCheckError]=useState("");
  const [stoppingChat,setStoppingChat]=useState<string|null>(null);
  const stoppingChatRef=useRef(false);
  const [stopNotice,setStopNotice]=useState("");
  const [choosingStop,setChoosingStop]=useState(false);
  const currentStop=[...messages].reverse().filter(canStopChat);
  const latestRequest=latestChatRequest(messages);
  const latestCancellable=latestRequest&&canStopChat(latestRequest)?latestRequest:undefined;
  const stopDraft=chatStopCommand(draft);
  const canRecover=!projectId&&enabled&&queueNotice.reconciling>0;
  async function requestChatStop(message:Message){
    if(stoppingChatRef.current||!canStopChat(message))return;
    stoppingChatRef.current=true;
    const epoch=snapshotEpoch.current;
    setStoppingChat(message.id);
    setStopNotice("");
    try{
      const result=await api<{status:string;local:string}>(scoped("/api/v1/chat/messages/"+encodeURIComponent(message.id)+"/stop?taskId="+encodeURIComponent(message.chatTaskId!)),{
        method:"POST",headers:{"x-csrf-token":csrfToken},
      });
      if(!mounted.current||snapshotEpoch.current!==epoch)return;
      setMessages(current=>current.map(m=>m.id===message.id&&m.chatTaskId===message.chatTaskId?
        {...m,taskStatus:result.status,chatStopRequested:result.local==="REQUESTED"||result.local==="STOPPED"}:m));
      setStopNotice(result.local==="STOPPED"?"Execução interrompida.":result.local==="REQUESTED"?
        "Interrupção solicitada. Se uma chamada já foi enviada, o provedor ainda pode concluí-la e cobrar o uso.":"Esta execução já terminou.");
      void load(undefined,true,false,{preserveSnapshotOnTransientFailure:true}).catch(()=>{});
    }catch(e){
      if(!mounted.current||snapshotEpoch.current!==epoch)return;
      if(e instanceof Error&&e.message==="UNAUTHENTICATED")lockPrivateChat();
      else setStopNotice("Não consegui confirmar a interrupção. Confira o estado da mensagem antes de continuar.");
    }finally{
      stoppingChatRef.current=false;
      if(mounted.current)setStoppingChat(null);
    }
  }
  async function resetChatHistory(){
    if(projectId||checkingQueue||busy||flight.current||refreshInFlight.current)return;
    refreshInFlight.current=true;
    setCheckingQueue(true);
    setQueueCheckError("");
    try{
      await api("/api/v1/chat/reset",{
        method:"POST",headers:{"x-csrf-token":csrfToken,"content-type":"application/json"},
        body:'{"confirm":"ARCHIVE_ACCOUNT_CHAT"}',
      });
      try{for(const key of [storageKey,reauthDraftKey,tabDraftKey])sessionStorage.removeItem(key);}catch{/* local storage unavailable */}
      window.location.reload();
    }catch(error){
      if(error instanceof Error&&error.message==="UNAUTHENTICATED")lockPrivateChat();
      else setQueueCheckError("Não consegui confirmar o reset. Nenhuma mensagem foi reenviada.");
    }finally{refreshInFlight.current=false;if(mounted.current)setCheckingQueue(false);}
  }
  async function checkAcceptedQueue(recoverHeldReceipt=false){
    if(flight.current||refreshInFlight.current)return;
    refreshInFlight.current=true;
    setCheckingQueue(true);
    setQueueCheckError("");
    const options={preserveSnapshotOnTransientFailure:true};
    try{
      if(recoverHeldReceipt){
        const data=await api<{outcome:string}>("/api/v1/chat/queue/recover?scope=held-receipt",{
          method:"POST",headers:{"x-csrf-token":csrfToken},
        });
        if(mounted.current)setQueueCheckError(heldReceiptNotice(data.outcome));
      }
      await load(undefined,true,false,options);
    }
    catch(error){
      if(mounted.current&&(recoverHeldReceipt||preserveHistorySnapshot(error,options)))
        setQueueCheckError(recoverHeldReceipt?"Não consegui conferir o recibo agora. Nenhuma mensagem foi reenviada.":"Não consegui consultar o andamento agora. O último estado conhecido continua acima.");
    }
    finally{refreshInFlight.current=false;if(mounted.current)setCheckingQueue(false);}
  }
  useEffect(()=>{
    const baseline=()=>{
      const sinceAcceptance=Date.now()-lastInteractiveAcceptance;
      // Keep recent replies responsive without keeping the fast cadence
      // indefinitely for held tasks or old restored conversations.
      return outstanding?(sinceAcceptance<30000?2000:sinceAcceptance<60000?5000:15000):45000;
    };
    let active=true,delay=baseline(),timer:number|undefined;
    function arm(){
      if(timer!==undefined)window.clearTimeout(timer);
      if(active&&document.visibilityState==="visible"&&navigator.onLine!==false)
        timer=window.setTimeout(()=>refresh(),delay);
    }
    function refresh(){
      if(!active)return;
      if(document.visibilityState!=="visible"||navigator.onLine===false||
        !viewport.current?.getClientRects().length||flight.current||refreshInFlight.current){arm();return;}
      const now=Date.now();
      if(now-lastRefreshAt.current<1500){arm();return;}
      lastRefreshAt.current=now;
      refreshInFlight.current=true;
      const observed=refreshProgress.current;
      void refreshRecent().catch(()=>{}).finally(()=>{
        refreshInFlight.current=false;
        if(!active)return;
        delay=outstanding||observed!==refreshProgress.current?baseline():Math.min(180000,delay*2);
        arm();
      });
    }
    const wake=()=>{delay=baseline();refresh();};
    arm();
    document.addEventListener("visibilitychange",wake);
    window.addEventListener("focus",wake);
    window.addEventListener("online",wake);
    return()=>{
      active=false;
      if(timer!==undefined)window.clearTimeout(timer);
      document.removeEventListener("visibilitychange",wake);
      window.removeEventListener("focus",wake);
      window.removeEventListener("online",wake);
    };
  },[outstanding,refreshRecent,lastInteractiveAcceptance]);
  async function refreshAfterAcceptance(notice:string,interactive=true){
    if(!mounted.current)return;
    if(interactive)setLastInteractiveAcceptance(Date.now());
    // The mutation has already succeeded. A failed history read does not
    // invalidate its receipt or make a fresh mutation a safe retry.
    await load(undefined,interactive,false,{preserveSnapshotOnTransientFailure:interactive}).catch(()=>{if(mounted.current)setError(notice+" Atualize o histórico; não envie de novo.");});
  }
  async function activateDispatch(){
    if(projectId||!admission.canActivate||flight.current)return;
    const clientRequestId=activationId.current??secureRequestId();
    if(!clientRequestId){setError(requestIdUnavailable);return;}
    activationId.current=clientRequestId;
    flight.current=true;setBusy(true);
    try{
      await api("/api/v1/control/dispatch",{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify({enabled:true,clientRequestId,reason:"Owner enabled dispatch from chat"})});
      activationId.current=null;
      await refreshAfterAcceptance("A retomada foi registrada.",false);
    }catch(e){
      if(mounted.current)setError(e instanceof Error&&e.message==="RECONCILIATION_REQUIRED"
        ?"Há uma execução anterior com resultado não confirmado. Resolva-a antes de retomar."
        :"Não consegui retomar a execução. Verifique a sessão e tente novamente.");
    }finally{flight.current=false;if(mounted.current)setBusy(false);}
  }
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();
    if(flight.current||reauthRequired||!draft.trim())return;
    const stopCommand=chatStopCommand(draft);
    if(stopCommand){
      if(stoppingChatRef.current)return;
      const number=specificChatStopSeq(draft);
      setDraft("");
      if(stopCommand==="LATEST"&&pending.current.length){
        setChoosingStop(false);
        setStopNotice("O envio mais recente ainda não foi confirmado. Confira o envio pendente antes de interromper.");
      }else if(number!==null){
        setChoosingStop(false);
        const target=currentStop.find(message=>message.seq===number);
        if(target)await requestChatStop(target);
        else setStopNotice("Esse pedido não está disponível para interromper.");
      }else if(stopCommand==="CHOOSE"&&currentStop.length){
        setStopNotice("");
        setChoosingStop(true);
      }else if(stopCommand==="LATEST"&&latestCancellable){
        setChoosingStop(false);
        await requestChatStop(latestCancellable);
      }else{
        setChoosingStop(false);
        setStopNotice(stopCommand==="LATEST"?"A última mensagem não tem uma resposta ativa para interromper.":"Não há uma resposta ativa para interromper.");
      }
      return;
    }
    if(fileTransferBusy){setError("Aguarde a verificação do arquivo antes de enviar a pergunta.");return;}
    const attachmentIds=composerFiles.map(file=>file.id);
    if(!enabled)return;
    if(needsModel){setError("O modo atual está indisponível.");return;}
    if(pending.current.some(receipt=>receipt.text===draft&&JSON.stringify(receipt.attachmentIds??[])===JSON.stringify(attachmentIds))){
      setError("Já existe um envio não confirmado com esse texto. Use o botão de tentar o mesmo envio na lista abaixo.");return;
    }
    if(pending.current.length>=outboxLimit){
      setError("Confira um dos envios pendentes antes de enviar outra mensagem.");return;
    }
    const clientMessageId=secureRequestId();
    if(!clientMessageId){setError(requestIdUnavailable);return;}
    const fields=new FormData(e.currentTarget);
    let source:Selection|undefined;
    if(fields.get("readAction")){
      if(projectId||attachmentIds.length||!fields.has("readConsent")){setError("Autorize a consulta em uma mensagem sem anexos.");return;}
      try{
        const action=fields.get("readAction");
        const value=(name:string)=>{
          const raw=String(fields.get(name)??"").trim();
          return action==="calendar.list"?new Date(raw).toISOString():raw;
        };
        source=readSelection.parse({action,first:value("readFirst"),second:value("readSecond"),...(fields.get("readFollowUp")?{followUp:fields.get("readFollowUp")}:{})});
        readInput(source);
      }catch{setError("Confira os parâmetros e as datas da consulta. O período máximo é de 366 dias.");return;}
    }
    const pageSource=!source&&!projectId&&!attachmentIds.length&&publicPageEnabled?publicPageFromMessage(draft):null;
    const next:Pending={...(source?{source}:{}),text:draft,clientMessageId,...(manualModes&&modelMode?{modelMode}:{}),...(attachmentIds.length?{attachmentIds}:pageSource?{pageSource}:{})};
    if(new TextEncoder().encode(JSON.stringify(next)).byteLength>24000){setError("Esta mensagem excede o transporte atual. Use Arquivos privados para enviar um texto em partes.");return;}
    await transmit(next,true);
  }
  async function transmit(p:Pending,fromDraft=false){
    if(flight.current||reauthRequired||!mounted.current||(!fromDraft&&!pending.current.some(row=>row.clientMessageId===p.clientMessageId&&row.text===p.text)))return;
    if(p.source&&(projectId||p.attachmentIds?.length||(!fromDraft&&!window.confirm("Autorizar novamente a consulta "+p.source.action+" "+p.source.first+" "+p.source.second+(p.source.followUp?" e "+p.source.followUp:"")+" e enviar o resultado ao modelo?"))))return;
    flight.current=true;setBusy(true);setError("");
    if(fromDraft){saveOutbox([...pending.current,p]);}
    try{
      const repository=projectId||p.attachmentIds?.length?null:chatRepositoryRead(p.text);
      const page=!repository&&!projectId?p.pageSource:null;
      await api(scoped("/api/v1/chat/messages"),{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify({clientMessageId:p.clientMessageId,text:p.text,...(p.modelMode?{modelMode:p.modelMode}:{}),...(p.attachmentIds?.length?{attachmentIds:p.attachmentIds}:{}),...(projectId?{projectId}:{}),...(p.source?{externalRead:{input:readInput(p.source),allowModelAccess:true,dispatchMode:"BEFORE_BRAIN",...(p.source.followUp?{followUp:p.source.followUp}:{})}}:repository?{
        externalRead:{input:{action:"github.repositorySnapshot",repo:repository.repo,...(repository.file?{file:repository.file}:{})},allowModelAccess:true,dispatchMode:repository.dispatchMode}
      }:page?{externalRead:{input:{action:"web.publicPage",url:page},allowModelAccess:true,dispatchMode:"ON_REQUEST"}}:{})})});
      if(!mounted.current)return;
      saveOutbox(pending.current.filter(row=>row.clientMessageId!==p.clientMessageId));
      if(p.source)setSourceKey(k=>k+1);
      setDraft(current=>current===p.text?"":current);
      if(p.attachmentIds?.length)setComposerFiles(files=>files.filter(file=>!p.attachmentIds!.includes(file.id)));
      // Receipt confirmed: history is a read, not part of submission. The
      // generation fence in load keeps earlier refreshes from winning.
      void refreshAfterAcceptance("A mensagem foi registrada.");
    }catch(error){
      if(!mounted.current)return;
      const code=error instanceof Error?error.message:"";
      if(code==="UNAUTHENTICATED"||code==="CSRF_INVALID"){
        lockPrivateChat();
        setError("A sessão precisa ser confirmada. Seu rascunho foi mantido.");
      }else if(["EXTERNAL_READ_APPROVAL_REQUIRED","INVALID_EXTERNAL_READ","EXTERNAL_READ_MAIN_ONLY"].includes(code)){
        saveOutbox(pending.current.filter(row=>row.clientMessageId!==p.clientMessageId));
        setError(code==="EXTERNAL_READ_APPROVAL_REQUIRED"?"Confirme o login e verifique se as leituras externas do chat estão habilitadas.":"Confira os dados da fonte e envie no chat pessoal sem anexos.");
      }else if(["DISPATCH_PAUSED","CHAT_RUNTIME_PENDING","CHAT_NOT_HOMOLOGATED","PROJECT_CHAT_NOT_ENABLED"].includes(code)){
        setEnabled(false);setStoredEnabled(false);
        // Configuration changed after the last snapshot. Read the current
        // admission reason so the owner sees the real recovery step.
        await load(undefined,true).catch(()=>{});
        if(mounted.current)setError("O servidor não habilitou o envio. Seu rascunho foi mantido.");
      }else if(["CHAT_MODEL_REQUIRED","CHAT_MODEL_UNAVAILABLE","INVALID_CHAT_MODEL"].includes(code)){
        saveOutbox(pending.current.filter(row=>row.clientMessageId!==p.clientMessageId));
        setError("O modelo selecionado não está disponível para este envio. Nenhum outro foi usado.");
      }else if(code==="BROWSER_REQUEST_TIMEOUT")setError("O navegador parou de esperar. O servidor pode ter recebido a mensagem. Confira o envio pendente; não envie outra cópia.");
      else if(["CHAT_REFERENCE_TOO_LARGE","CHAT_REFERENCE_NOT_FOUND","CHAT_REFERENCE_CHANGED","REFERENCES_NOT_SUPPORTED"].includes(code)){
        saveOutbox(pending.current.filter(row=>row.clientMessageId!==p.clientMessageId));
        setError(code==="CHAT_REFERENCE_TOO_LARGE"?"Os textos excedem o limite combinado. Retire um arquivo e tente novamente.":
          code==="REFERENCES_NOT_SUPPORTED"?"O chat não está aceitando anexos agora. Seu texto e sua seleção foram preservados.":
          "Um arquivo não está mais disponível ou mudou. Remova-o e anexe a versão atual.");
      }else setError("Envio não confirmado. Confira o envio pendente com o mesmo identificador.");
    }
    finally{flight.current=false;if(mounted.current)setBusy(false);}
  }
  function attachComposerFile(file:ComposerFile){
    if(!composerFilesEnabled||projectId||!canonicalChatAttachmentIds([file.id]))return;
    if(composerFiles.some(existing=>existing.id===file.id))return;
    if(composerFiles.length>=maxChatReferenceFiles||composerFiles.reduce((size,item)=>size+item.bytes,file.bytes)>maxChatReferenceBytes){
      setError("Os textos do próximo pedido podem somar até 12 KB, em até quatro arquivos. O arquivo enviado continua na sua biblioteca.");
      return;
    }
    setComposerFiles(files=>files.some(item=>item.id===file.id)?files:[...files,file]);
  }
  function toggleMic(){
    if(listening){speechSession.current?.stop();return;}
    if(!sttSupported)return;
    if(speechSession.current?.isListening())return;
    speechSession.current=createSpeechSession({lang:locale,onFinal:text=>setDraft(current=>appendTranscript(current,text)),onError:()=>{setListening(false);setError("Não consegui captar o áudio. Você pode digitar a mensagem.");},onEnd:()=>setListening(false)});
    if(speechSession.current.start())setListening(true);else setError("Voz indisponível neste navegador. Você pode digitar a mensagem.");
  }
  async function sendStored(artifactId:string,question?:string){
    if(!enabled||!storedEnabled||flight.current)return;
    if(needsModel){setError("O modo atual está indisponível.");return;}
    let questionKey="";
    if(question){
      try{questionKey="."+Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(question))),n=>n.toString(16).padStart(2,"0")).join("");}
      catch{setError(requestIdUnavailable);return;}
      if(!mounted.current||flight.current)return;
    }
    const key="aion.stored."+userId+"."+artifactId+(manualModes&&modelMode?"."+modelMode:"")+questionKey;
    let clientMessageId=storedIds.current.get(key);
    try{clientMessageId=sessionStorage.getItem(key)??clientMessageId;}catch{/* keep the ID in this tab */}
    clientMessageId=clientMessageId??secureRequestId()??undefined;
    if(!clientMessageId){setError(requestIdUnavailable);return;}
    try{sessionStorage.setItem(key,clientMessageId);}catch{/* keep the ID in this tab */}
    storedIds.current.set(key,clientMessageId);
    flight.current=true;setBusy(true);setError("");
    try{await api("/api/v1/chat/messages",{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify({clientMessageId,contentRef:artifactId,...(question?{storedTextQuestion:question}:{}),...(manualModes&&modelMode?{modelMode}:{})})});await refreshAfterAcceptance("O texto foi registrado.");}
    catch{setError("Envio do texto não confirmado. Retome pelo mesmo arquivo.");}
    finally{flight.current=false;if(mounted.current)setBusy(false);}
  }
  async function beginEdit(m:Message){
    if(m.role!=="USER"||m.superseded||flight.current)return;
    const epoch=snapshotEpoch.current;
    try{
      const content=m.contentText!==null?m.contentText:(await api<{text:string|null}>(scoped("/api/v1/chat/messages/"+m.id+"/content"))).text;
      if(!mounted.current||snapshotEpoch.current!==epoch)return;
      if(content===null){setError("Texto armazenado em arquivo: use um novo upload para a revisão.");return;}
      setEdit({id:m.id,version:m.version,text:content});
    }catch(error){
      if(!mounted.current||snapshotEpoch.current!==epoch)return;
      if(error instanceof Error&&error.message==="UNAUTHENTICATED")lockPrivateChat();
      else setError("Não foi possível abrir a versão original.");
    }
  }
  async function revise(m:{id:string;version:number},action:"revisions"|"regenerate",text?:string){
    if(!enabled||flight.current)return;
    if(needsModel){setError("O modo atual está indisponível.");return;}
    const revisionMode=manualModes?modelMode:null;
    const key=JSON.stringify([m.id,m.version,action,text??null,...(revisionMode?[revisionMode]:[])]);
    // Store only a stable request ID and digest, not another plaintext copy.
    let digest:string;
    try{
      digest=Array.from(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256",new TextEncoder().encode(key))),n=>n.toString(16).padStart(2,"0")).join("");
    }catch{if(mounted.current)setError(requestIdUnavailable);return;}
    if(!mounted.current||flight.current)return;
    const cacheKey="aion.revision."+userId+"."+digest;
    let clientMessageId=revisionIds.current.get(digest);
    try{clientMessageId=sessionStorage.getItem(cacheKey)??clientMessageId;}catch{/* retain in memory */}
    clientMessageId=clientMessageId??secureRequestId()??undefined;
    if(!clientMessageId){setError(requestIdUnavailable);return;}
    try{sessionStorage.setItem(cacheKey,clientMessageId);}catch{/* retain in memory */}
    revisionIds.current.set(digest,clientMessageId);
    const body=JSON.stringify({clientMessageId,expectedVersion:m.version,...(revisionMode?{modelMode:revisionMode}:{}),...(action==="revisions"?{text}:{})});
    if(new TextEncoder().encode(body).byteLength>24000){setError("Texto extenso: use upload em partes para uma nova revisão.");return;}
    flight.current=true;setBusy(true);setError("");
    try{await api(scoped("/api/v1/chat/messages/"+m.id+"/"+action),{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},body});
      if(mounted.current)setEdit(null);await refreshAfterAcceptance("O pedido de revisão foi registrado.");
    }catch(e){if(mounted.current)setError("Revisão não confirmada: "+(e instanceof Error?e.message:"indisponível")+". Atualize ou repita o mesmo pedido.");}
    finally{flight.current=false;if(mounted.current)setBusy(false);}
  }
  const expand=useCallback(async(m:Message,automatic=false)=>{
    if(reading.current.has(m.id))return;
    reading.current.add(m.id);
    if(!automatic)setReadFailures(old=>{const next={...old};delete next[m.id];return next;});
    const epoch=snapshotEpoch.current;
    try{
      if(m.generationId){
        const previous=segments[m.id],after=previous?.generationId===m.generationId?previous.after:0;
        const limit=16;
        const page=await api<{kind:string;generationId:string;segments:{segmentNo:number;text:string}[];after:number;hasMore:boolean}>(scoped("/api/v1/chat/messages/"+m.id+"/segments?generationId="+encodeURIComponent(m.generationId)+"&after="+after+"&limit="+limit));
        if(!mounted.current||snapshotEpoch.current!==epoch)return;
        if(page.kind!=="PAGE"||page.generationId!==m.generationId)throw Error("GENERATION_CHANGED");
        setSegments(old=>{
          const current=old[m.id];
          if(current?.generationId===page.generationId&&(current.after>after||current.version>m.version))return old;
          return {...old,[m.id]:{generationId:page.generationId,text:(previous?.generationId===page.generationId?previous.text:"")+page.segments.map(s=>s.text).join(""),after:page.after,hasMore:page.hasMore,version:m.version}};
        });return;
      }
      const data=await api<{text:string|null;generationId:string|null;downloadPath?:string}>(scoped("/api/v1/chat/messages/"+m.id+"/content"));
      if(!mounted.current||snapshotEpoch.current!==epoch)return;
      if(data.text===null){
        const allowed=projectId?data.downloadPath===scoped("/api/v1/chat/messages/"+m.id+"/content")+"&download=1":
          !!data.downloadPath&&/^\/api\/v1\/artifacts\/[0-9a-f-]{36}\/content$/i.test(data.downloadPath);
        if(!allowed||!data.downloadPath)throw Error("CONTENT_UNAVAILABLE");
        const url=data.downloadPath;
        setDeferredFiles(old=>({...old,[m.id]:{version:m.version,url}}));return;
      }
      setMessages(current=>current.map(x=>x.id===m.id&&x.version===m.version?{...x,contentText:data.text,contentDeferred:false}:x));
    }catch(error){
      if(!mounted.current||snapshotEpoch.current!==epoch)return;
      if(error instanceof Error&&error.message==="UNAUTHENTICATED")lockPrivateChat();
      else setReadFailures(old=>({...old,[m.id]:m.version}));
    }finally{reading.current.delete(m.id);}
  },[scoped,segments,lockPrivateChat,projectId]);
  const log=useRef<HTMLOListElement>(null);
  useEffect(()=>{
    const root=log.current;
    if(!root||historyStatus!=="ready"||reauthRequired)return;
    let frame=0;
    function readVisibleReplies(){
      if(!root||document.visibilityState!=="visible"||navigator.onLine===false||!root.getClientRects().length)return;
      const bounds=root.getBoundingClientRect();
      const entries=new Map(messages.map(m=>[m.id,m]));
      for(const row of root.querySelectorAll<HTMLElement>("[data-reply-id]")){
        if(reading.current.size>=4)break;
        const box=row.getBoundingClientRect();
        if(box.bottom<bounds.top-160||box.top>bounds.bottom+160)continue;
        const message=entries.get(row.dataset.replyId??"");
        if(!message||!message.contentDeferred||!["STREAMING","COMPLETE","PARTIAL"].includes(message.status)||reading.current.has(message.id))continue;
        const existing=segments[message.id];
        if(message.generationId&&existing?.generationId===message.generationId&&existing.version===message.version&&(!existing.hasMore||existing.after>=32))continue;
        if(deferredFiles[message.id]?.version===message.version)continue;
        const key=message.id+":"+message.generationId+":"+message.version+":"+(existing?.after??0);
        if(autoReadKeys.current.has(key))continue;
        if(autoReadKeys.current.size>=96){
          const first=autoReadKeys.current.values().next().value;
          if(first!==undefined)autoReadKeys.current.delete(first);
        }
        autoReadKeys.current.add(key);
        void expand(message,true);
      }
    }
    function schedule(){cancelAnimationFrame(frame);frame=requestAnimationFrame(readVisibleReplies);}
    const resize=typeof ResizeObserver!=="undefined"?new ResizeObserver(schedule):null;
    resize?.observe(root);
    schedule();
    root.addEventListener("scroll",schedule,{passive:true});
    document.addEventListener("visibilitychange",schedule);
    window.addEventListener("online",schedule);
    return()=>{
      resize?.disconnect();cancelAnimationFrame(frame);root.removeEventListener("scroll",schedule);
      document.removeEventListener("visibilitychange",schedule);window.removeEventListener("online",schedule);
    };
  },[deferredFiles,expand,historyStatus,messages,reauthRequired,segments,readFailures,home]);
  const uploads=useRef<HTMLDivElement>(null);
  const [clipOpen,setClipOpen]=useState(false),[uploadBusy,setUploadBusy]=useState(false);
  const clipTrigger=useRef<HTMLButtonElement>(null);
  function chooseAttachment(kind:"camera"|"photos"|"files"|"advanced"){
    setClipOpen(false);
    if(!privateUploadsEnabled||projectId||reauthRequired||uploadBusy)return;
    if(kind==="advanced"){
      const panel=uploads.current?.querySelector<HTMLDetailsElement>("[data-uploads-advanced]");
      if(panel)panel.open=true;
      return;
    }
    // Directly inside the owner's gesture so Safari can show the native picker.
    uploads.current?.querySelector<HTMLInputElement>('[data-native-picker="'+kind+'"]')?.click();
  }
  const [uploadToolsOpen,setUploadToolsOpen]=useState(false);
  useEffect(()=>{
    const el=uploads.current;if(!el)return;
    const report=()=>setUploadToolsOpen(!!el.querySelector("details[open]"));
    el.addEventListener("toggle",report,true);
    report();
    return()=>el.removeEventListener("toggle",report,true);
  },[]);
  useEffect(()=>{
    onUpdateBlockedChange?.(busy||!!draft.trim()||outbox.length>0||!!edit||listening||uploadToolsOpen||uploadBusy||clipOpen);
  },[onUpdateBlockedChange,busy,draft,outbox.length,edit,listening,uploadToolsOpen,uploadBusy,clipOpen]);
  useEffect(()=>()=>onUpdateBlockedChange?.(false),[onUpdateBlockedChange]);
  const followingTail=useRef(true);
  const lastVisibleScroll=useRef(0);
  const returnToHistory=useRef(false);
  const visibleAnchor=useRef<{el:HTMLElement;top:number}|null>(null);
  const rendered=useRef<{first:number|undefined;last:string|undefined}|null>(null);
  const [newBelow,setNewBelow]=useState(false);
  const firstSeq=messages[0]?.seq,last=messages.at(-1)?.id;
  function captureVisibleAnchor(el:HTMLOListElement){
    const boundary=el.getBoundingClientRect().top;
    visibleAnchor.current=null;
    if(followingTail.current)return;
    for(const child of el.children){
      if(!(child instanceof HTMLElement)||!child.dataset.chatMessage)continue;
      const box=child.getBoundingClientRect();
      if(box.bottom>boundary){visibleAnchor.current={el:child,top:box.top};break;}
    }
  }
  function onHistoryScroll(el:HTMLOListElement){
    if(!active||!el.clientHeight)return;
    lastVisibleScroll.current=el.scrollTop;
    followingTail.current=isChatNearBottom(el.scrollTop,el.scrollHeight,el.clientHeight);
    captureVisibleAnchor(el);
    if(followingTail.current)setNewBelow(false);
  }
  useLayoutEffect(()=>{
    const el=log.current;
    if(!active){returnToHistory.current=true;return;}
    if(!el||!el.clientHeight)return;
    const returning=returnToHistory.current;
    returnToHistory.current=false;
    const previous=rendered.current;
    if(!last&&previous?.last){
      followingTail.current=true;
      visibleAnchor.current=null;
      setNewBelow(false);
    }
    const anchor=visibleAnchor.current;
    if(returning&&!followingTail.current&&(!anchor||!el.contains(anchor.el)))el.scrollTop=lastVisibleScroll.current;
    const target=chatScrollAfterUpdate({following:followingTail.current,scrollHeight:el.scrollHeight,
      scrollTop:el.scrollTop,prepended:returning||(previous?.first!==undefined&&firstSeq!==undefined&&firstSeq<previous.first),
      anchorDelta:anchor&&el.contains(anchor.el)?anchor.el.getBoundingClientRect().top-anchor.top:null});
    if(target!==null)el.scrollTop=target;
    if(!followingTail.current&&previous?.last&&last&&previous.last!==last)setNewBelow(true);
    rendered.current={first:firstSeq,last};
    lastVisibleScroll.current=el.scrollTop;
    captureVisibleAnchor(el);
  },[active,firstSeq,last,segments]);
  function jumpToLatest(){
    const el=log.current;
    if(!el)return;
    followingTail.current=true;
    visibleAnchor.current=null;
    el.scrollTop=el.scrollHeight;
    el.focus({preventScroll:true});
    setNewBelow(false);
  }
  function saveReauthDraft(event:MouseEvent<HTMLAnchorElement>){
        if(!draft.trim())return;
        try{
          if(new TextEncoder().encode(draft).byteLength>24000)throw Error("DRAFT_TOO_LARGE");
          // Keep only this account/tab's explicit reauthentication draft.
          // It is restored as editable text, never sent automatically.
          sessionStorage.setItem(reauthDraftKey,draft);
        }catch{
          event.preventDefault();
          setError("Não dá para guardar este rascunho durante o login. Copie o texto e limpe a caixa antes de confirmar o login.");
        }
  }
  const [dismissed,dismiss]=useState(0);
  const [more,setMore]=useState(false);
  const landing=!!navigate&&!projectId&&!reauthRequired&&historyStatus==="ready"&&!latestCancellable&&!busy&&!outbox.length&&
    ((!messages.length)||home>dismissed);
  const hour=new Date().getHours();
  function suggest(text:string){
    setDraft(current=>current.trim()?current+" "+text:text);
    document.getElementById(messageFieldId)?.focus();
  }
  const greeting=buildGreeting(preferredName);

  const hasRunningTurn=messages.some(m=>m.role==="USER"&&m.taskStatus==="RUNNING");
  const orbState:AionVisualState=historyStatus==="unavailable"?"error":listening?"listening":narration?.phase==="playing"?"speaking":
    reauthRequired?"waiting":hasRunningTurn?"executing":actionableWait||busy||!enabled?"waiting":"idle";
  const orbLabel=historyStatus==="loading"?"Verificando chat":reauthRequired?"Confirme seu login":
    !enabled&&historyStatus==="ready"?"Envio indisponível":busy&&!hasRunningTurn?"Enviando":undefined;

  return <section ref={viewport} aria-label="Conversa AION" className={landing?"conversation landing":"conversation"}>
    <audio ref={narrationAudioRef} preload="auto" hidden aria-hidden="true"/>
    {landing&&<section className="launch" aria-label="Início">
      <div className="aurora" aria-hidden="true">
        <svg viewBox="0 0 600 108" fill="none"><defs>
          <linearGradient id="crest"><stop stopColor="#2444ff" stopOpacity="0"/><stop offset=".23" stopColor="#5056ff"/><stop offset=".52" stopColor="#17baff"/><stop offset=".8" stopColor="#5558ff"/><stop offset="1" stopColor="#4034ff" stopOpacity="0"/></linearGradient>
        </defs>
        {Array.from({length:12},(_,i)=><path key={i} stroke="url(#crest)" strokeWidth=".85" opacity={.14+i*.023}
          d={`M0 ${65-i} C118 ${70+i*3} 147 ${-20+i*6} 240 ${48+i*3} S420 ${24-i*3} 480 ${36+i*3} Q532 ${56+i*3} 600 52`}/>)}
        <path stroke="url(#crest)" strokeWidth="1.5" d="M0 69C90 71 105 4 215 54S322 96 390 56 505 84 600 48"/>
        <path stroke="url(#crest)" opacity=".42" d="M0 64Q115 46 158 40T280 83 398 57 600 65"/></svg>
        <i className="halo"/>
      </div>
      <h1>{hour<6||hour>=18?"Boa noite":hour<12?"Bom dia":"Boa tarde"}, <span>{preferredName||"Barboza"}.</span></h1>
      <p>Em que posso te ajudar agora?</p>
      <div className="launch-actions">
        <button onClick={()=>navigate?.("missions")}><Icon name="bolt"/>Executar<br/>uma missão</button>
        <button onClick={()=>suggest("Me ajude a planejar minha semana.")}><Icon name="routines"/>Planejar<br/>minha semana</button>
        <button onClick={()=>navigate?.("projects")}><Icon name="projects"/>Avançar em<br/>um projeto</button>
        {(composerFilesEnabled||storedEnabled)&&privateUploadsEnabled&&
          <button disabled={uploadBusy} onClick={()=>chooseAttachment("files")}><Icon name="chart"/>Analisar<br/>um documento</button>}
        <button onClick={()=>suggest("Quero desenvolver uma ideia sobre ")}><Icon name="idea"/>Trazer<br/>uma ideia</button>
        <button aria-expanded={more} onClick={()=>setMore(!more)}><Icon name="more"/>Outras<br/>ações</button>
      </div>
      {more&&<div className="launch-more"><button onClick={()=>navigate?.("memory")}>Memória</button><button onClick={()=>navigate?.("routines")}>Rotinas</button>
        <button onClick={()=>navigate?.("settings")}>Configurações</button>
        {!projectId&&<button type="button" onClick={()=>suggest("Prepare uma proposta de alteração para o GitHub, sem gravar nada. Leia primeiro a main do repositório e os arquivos indicados. Na resposta, inclua um único bloco aion-commit em Markdown com JSON contendo repository (dono/repo), expectedHead (SHA inteiro verificado), message e edits (lista de path e text com o conteúdo completo de cada arquivo). Não invente o SHA. Repositório e alteração: ")}>Preparar commit no GitHub</button>}</div>}
      {(messages.length>0)&&<button className="resume-chat" onClick={()=>{dismiss(home);requestAnimationFrame(jumpToLatest);}}>Voltar à conversa</button>}
    </section>}
    <div className="chat-toolbar flex gap-4"><div className="chat-state"><AionOrb state={orbState} size="compact" locale={locale} label={orbLabel}/></div><button type="button" onClick={()=>void load().catch(()=>setError("Histórico indisponível."))}>Atualizar</button>
    {cursor&&<button type="button" onClick={()=>void load(cursor).catch(()=>setError("Página indisponível."))}>Mensagens anteriores</button>}</div>
    {newBelow&&<button type="button" className="self-start underline" onClick={jumpToLatest}>Ir para mensagens recentes</button>}
    <ol ref={log} tabIndex={-1} onScroll={event=>onHistoryScroll(event.currentTarget)} style={{overflowAnchor:"none"}}
      aria-label="Histórico" className="max-h-[55vh] overflow-auto space-y-3" aria-live="polite">
      {(greetingVisible||(!messages.length&&historyStatus==="ready"))&&<li className="flex welcome"><i className="halo chat-mark" aria-hidden="true"/><div><strong>{greeting.split("! ")[0]}!</strong>Como posso ajudar hoje?</div></li>}
      {messages.flatMap(m=>{const reasonText=chatTaskReasonText(m.taskStatus??m.status,m.taskReason);const shortStatus=mobileChatStatus(m.taskStatus??m.status,m.chatStopRequested===true,m.taskReason);const assistant=m.role==="ASSISTANT", loaded=segments[m.id]?.generationId===m.generationId?segments[m.id]:undefined;
        const file=deferredFiles[m.id]?.version===m.version?deferredFiles[m.id]:undefined;
        const readFailed=readFailures[m.id]===m.version;
        const commitProposal=assistant&&m.status==="COMPLETE"&&!m.superseded&&!projectId&&!reauthRequired&&
          (!m.contentDeferred||!!loaded?.text&&!loaded.hasMore)
          ?parseMainCommitProposal(loaded?.text??m.contentText):null;
        return [<li key={m.id} data-chat-message="1" data-reply-id={assistant?m.id:undefined} className={"chat-message-row flex gap-2 "+(m.role==="USER"?"flex-row-reverse":"flex-row")} >
        {assistant?<i aria-hidden="true" className="halo chat-mark"/>:<Avatar name={preferredName||"Barboza"}/>}
        <div className={"chat-message "+(assistant?"chat-response":"chat-prompt")}>
        <strong className="sr-only">{m.role==="USER"?"Você":"A.I.O.N."}</strong>
        <div className="chat-message-text">{loaded?.text||m.contentText||m.preview||""}</div>
        {assistant&&m.status==="STREAMING"&&m.replyToId&&checkingReceiptIds.has(m.replyToId)&&
          <small className="block text-xs text-amber-200">Resposta parcial. Confirmação pendente.</small>}
        {commitProposal&&<GitHubMainCommit key={m.id+":"+m.version} proposal={commitProposal} csrfToken={csrfToken} messageKey={m.id+":"+m.version}/>}
        {m.searchStatus&&<small role="status">{m.searchStatus}</small>}
        {reasonText&&<small className="block text-xs text-amber-200">{reasonText}</small>}
        {file&&<a className="chat-inline-action" href={file.url} download><Icon name="download"/>Baixar arquivo</a>}
        {m.contentDeferred&&!file&&(readFailed
          ?<button className="chat-inline-action" onClick={()=>void expand(m)} type="button">Tentar carregar o texto</button>
          :loaded?.hasMore&&loaded.after>=32
            ?<button className="chat-inline-action" onClick={()=>void expand(m)} type="button">Ler restante</button>
            :assistant&&!loaded?.text&&!m.contentText&&!m.preview&&<span className="chat-message-status">Carregando resposta…</span>)}
        {!assistant&&m.contentDeferred&&!file&&!readFailed&&<button className="chat-inline-action" type="button" onClick={()=>void expand(m)}>Carregar mensagem</button>}
        {m.superseded?<small className="block text-slate-400">Versão anterior preservada</small>:m.revisionOfId?<small className="block text-sky-300">Versão revisada</small>:null}
        {enabled&&!busy&&!m.superseded&&((m.role==="USER"&&["COMPLETED","PARTIAL","BLOCKED","FAILED","CANCELLED"].includes(m.taskStatus??""))||
          (m.role==="ASSISTANT"&&["COMPLETE","PARTIAL"].includes(m.status)))&&
          <details className="message-actions"><summary title="Opções da mensagem" aria-label="Opções da mensagem"><Icon name="more"/></summary>
            {m.role==="USER"?<button type="button" onClick={()=>void beginEdit(m)}>Editar em nova versão</button>:
              <button type="button" onClick={()=>void revise(m,"regenerate")}>Regenerar (nova execução)</button>}
            {!projectId&&!reauthRequired&&m.role==="USER"&&m.contentText&&
              (proposal[m.id]?<p role="status">{proposal[m.id]}</p>:<button type="button" onClick={()=>void proposeMemory(m)}>Propor como memória pessoal</button>)}
          </details>}
        {!reauthRequired&&m.role==="ASSISTANT"&&m.status==="COMPLETE"&&!m.superseded&&!file&&(!m.contentDeferred||!!loaded?.text||!!m.contentText||!!m.generationId)&&<div className="chat-audio">
          <button type="button" className="chat-inline-action" title="Voz de IA da ElevenLabs" onClick={()=>void toggleNarration(m)}>
            <Icon name="sound"/>{narration?.id===m.id&&narration.version===m.version&&narration.phase==="playing"?"Parar leitura":
              narration?.id===m.id&&narration.version===m.version&&narration.phase==="loading"?"Cancelar espera":
              narration?.id===m.id&&narration.version===m.version&&narration.phase==="ready"?"Tocar áudio":
              narration?.id===m.id&&narration.version===m.version&&narration.phase==="finished"?"Repetir áudio":"Ouvir resposta"}
          </button>
          {narration?.id===m.id&&narration.version===m.version&&narration.parts>1&&<small>Parte {narration.part} de {narration.parts}</small>}
          {narration?.id===m.id&&narration.version===m.version&&narration.phase==="finished"&&narration.part<narration.parts&&
            <button type="button" className="chat-inline-action" onClick={()=>void nextNarration(m)}>Ouvir próxima parte</button>}
          {narration?.id===m.id&&narration.version===m.version&&narration.phase==="loading"&&<p role="status" className="text-xs text-slate-300">Preparando áudio…</p>}
          {narration?.id===m.id&&narration.version===m.version&&narration.phase==="ready"&&<p role="status" className="text-xs text-slate-300">Áudio pronto. Toque para ouvir.</p>}
          {narration?.id===m.id&&narration.version===m.version&&narration.phase==="error"&&<p role="status" className="text-sm text-amber-200">{narration.message}</p>}
        </div>}
        {!reauthRequired&&!projectId&&!m.superseded&&m.documentMission&&m.role==="USER"&&["QUEUED","RUNNING"].includes(m.taskStatus??"")&&
          <p role="status">Missão PDF · {m.taskStatus==="RUNNING"?"Preparando o conteúdo":"Na fila"}. Você pode fechar o app. O arquivo aparecerá nesta conversa.</p>}
        {!reauthRequired&&(exportEnabled||m.documentMission)&&!projectId&&m.role==="ASSISTANT"&&m.status==="COMPLETE"&&m.generationId&&!m.superseded&&
          <ChatExport key={m.id+":"+m.version+":"+m.generationId} readOnly={!exportEnabled} automatic={m.documentMission} message={m.id} csrfToken={csrfToken}/>}
        <MessageTime createdAt={m.createdAt}/>
        {shortStatus&&<small className="block text-xs text-slate-400 sm:hidden">{shortStatus}</small>}
        {m.chatStopRequested&&stopEligibleStatuses.has(m.taskStatus??"")&&<small className="hidden text-amber-200 sm:block">Interrupção solicitada</small>}
        {(shortStatus||m.taskReason)&&<small className="hidden text-slate-400 sm:block">{taskStatusLabels[m.taskStatus??m.status]??(m.taskStatus??m.status)}{m.taskReason==="CHAT_RESPONSE_UNAVAILABLE"?" · A chamada foi conciliada, mas a resposta não pôde ser recuperada.":m.taskReason==="CONTEXT_CHUNK_NEXT"?" — Processando trechos do texto original":m.taskReason==="CHUNK_OUTPUT_REQUIRES_REVIEW"?" — Texto preservado; consolidação incompleta":m.taskReason==="CONTEXT_REQUIRES_CHUNKING"?" — Entrada requer processamento em partes":m.taskReason==="RESPONSE_CONTINUATION"?" · Continuando resposta":m.taskReason==="CHAT_REFERENCE_CHANGED"||m.taskReason==="CHAT_REFERENCE_NOT_FOUND"?" · Um texto foi removido ou mudou de versão":m.taskReason==="CHAT_REFERENCE_TOO_LARGE"?" · Use textos menores ou uma consulta mais específica":""}</small>}</div></li>];})}
    </ol>
    {historyStatus==="ready"&&(!landing||canRecover||queueCheckError)&&(queueNotice.waiting>0||queueCheckError)&&<section aria-label="Mensagens recebidas em processamento" className={(canRecover||queueCheckError?"block ":"hidden ")+"mx-2 shrink-0 text-sm sm:block sm:rounded-xl sm:border sm:border-sky-400/30 sm:px-3 sm:py-2"}>
      {queueNotice.waiting>0&&<p role="status" className={queueNotice.reconciling>0?"text-amber-200":"hidden sm:block"}>{queueNotice.reconciling>0
        ?"Uma resposta anterior ainda está em conferência. Não envie outra cópia. Você pode fazer outra pergunta sem limpar o chat."
        :"Mensagem recebida. O processamento pode continuar em segundo plano. Não é preciso enviar de novo."}</p>}
      {queueNotice.waiting>0&&<button type="button" className="hidden underline sm:inline" disabled={checkingQueue||busy} onClick={()=>void checkAcceptedQueue()}>
        {checkingQueue?"Consultando…":"Consultar andamento"}
      </button>}
      {canRecover&&<button type="button" className="min-h-11 text-sky-300 underline sm:ml-3 sm:min-h-0" disabled={checkingQueue||busy} onClick={()=>void checkAcceptedQueue(true)}>Tentar recuperar resposta anterior</button>}
      {!projectId&&canRecover&&!resetArmed&&<button type="button" className="ml-3 min-h-11 text-sky-300 underline" disabled={checkingQueue||busy} onClick={()=>setResetArmed(true)}>Começar chat limpo</button>}
      {!projectId&&canRecover&&resetArmed&&<div className="mt-2">
        <p>O histórico fica guardado. Mensagens antigas não entram na fila nova nem são reenviadas.</p>
        <button type="button" className="min-h-11 underline" disabled={checkingQueue||busy} onClick={()=>void resetChatHistory()}>Confirmar reset do chat</button>
        <button type="button" className="ml-3 min-h-11 underline" disabled={checkingQueue} onClick={()=>setResetArmed(false)}>Voltar</button>
      </div>}
      {queueCheckError&&<p role="status">{queueCheckError}</p>}
    </section>}
    {mission&&<section className="running" aria-label="Acompanhamento de missão">
      <div><strong>{mission.name}</strong><small>{mission.status}{mission.total&&mission.done!==undefined?" · "+mission.done+"/"+mission.total+" etapas concluídas":""}</small></div>
      <button type="button" onClick={mission.open}>Ver missão</button>
      {mission.total&&mission.done!==undefined&&mission.done>=0&&mission.done<=mission.total?<progress max={mission.total} value={mission.done} aria-label="Etapas do plano concluídas"/>:null}
      {((mission.running??0)>0||(mission.waiting??0)>0)&&<small className="mission-counts">
        {mission.running??0} em execução · {mission.waiting??0} aguardando
      </small>}
    </section>}
    {edit&&<div className="grid gap-2 rounded-lg border border-slate-600 p-3">
      <label htmlFor={editFieldId}>Revisar mensagem — original preservado</label>
      <textarea id={editFieldId} rows={4} value={edit.text} disabled={busy} onChange={e=>setEdit({...edit,text:e.target.value})} className="rounded-lg bg-slate-900 p-3"/>
      <button type="button" disabled={busy||!edit.text.trim()} onClick={()=>void revise(edit,"revisions",edit.text)}>Salvar revisão e gerar resposta</button>
      <button type="button" disabled={busy} onClick={()=>setEdit(null)}>Cancelar edição</button>
    </div>}
    <div ref={uploads} className="extras">
    {!reauthRequired&&!projectId&&privateUploadsEnabled&&<PrivateUploads remainingBytes={composerFiles.length>=maxChatReferenceFiles?0:maxChatReferenceBytes-composerFiles.reduce((total,item)=>total+item.bytes,0)} userId={userId} csrfToken={csrfToken} onUploadBusy={setUploadBusy} onFileTransfer={setFileTransferBusy} onAttach={composerFilesEnabled?attachComposerFile:undefined} onComparisonAccepted={()=>refreshAfterAcceptance("O pedido com os textos foi registrado.")} onSend={enabled&&storedEnabled&&!busy?sendStored:undefined}/>}
    </div>
    {historyStatus==="loading"&&<p id={draftStatusId} role="status" className="mx-2 shrink-0">Consultando o histórico privado…</p>}
    {historyStatus==="unavailable"&&<p id={draftStatusId} role="status" className="mx-2 shrink-0 text-amber-200">Não foi possível confirmar o acesso ao histórico agora. O envio está pausado. <button type="button" className="underline" onClick={()=>void load().catch(()=>{})}>Tentar novamente</button></p>}
    {historyStatus==="ready"&&!enabled&&<div className="mx-2 shrink-0 rounded-xl border border-amber-400/40 px-3 py-2 text-amber-200"><p id={draftStatusId} role="status">{
      admission.state==="DISPATCH_PAUSED"?"A execução está pausada pelo controle da sua conta.":
      admission.state==="CHAT_RUNTIME_PENDING"?(runtimeIssueText.get(admission.diagnostic??"")??"O modelo ou a fila ainda não está configurado para receber mensagens."):
      admission.state==="CHAT_NOT_HOMOLOGATED"?"O servidor ainda não liberou o envio neste ambiente.":
      admission.state==="PROJECT_CHAT_NOT_ENABLED"?"O envio ainda não está disponível neste projeto.":
      "Histórico disponível em modo somente leitura. O envio ainda não está habilitado."
    } Você pode escrever um rascunho.</p>{!projectId&&admission.state==="DISPATCH_PAUSED"&&(admission.canActivate
      ?<button type="button" disabled={busy} onClick={()=>void activateDispatch()} className="underline">Retomar execuções da conta</button>
      :<a href="/api/auth/google/start?return=%2F" className="underline" onClick={saveReauthDraft}>Confirme seu login para retomar</a>)}</div>}
    {reauthRequired&&<p role="status" className="text-amber-300"><a href="/api/auth/google/start?return=%2F" className="underline" onClick={saveReauthDraft}>Confirme seu login de novo</a></p>}
    {error&&<p role="alert" className="text-amber-300">{error}</p>}
    {!reauthRequired&&outbox.length>0&&<section aria-label="Envios pendentes" className="rounded-lg border border-slate-600 p-3">
      <p>O servidor pode já ter recebido estes envios. Tentar de novo usa a mesma mensagem e o mesmo identificador, sem criar outro envio.</p>
      {outbox.map(item=><div key={item.clientMessageId} className="mt-2">
        <p className="break-words text-sm">{item.text.length>160?item.text.slice(0,160)+"…":item.text}</p>
        <button type="button" disabled={busy} className="mr-3 underline" onClick={()=>void transmit(item)}>Tentar o mesmo envio</button>
        <button type="button" disabled={busy} className="underline" onClick={()=>{
          if(window.confirm("Remover da lista deste navegador? Isso não cancela o envio e reenviar o texto pode criar uma cópia.")){
            saveOutbox(pending.current.filter(row=>row.clientMessageId!==item.clientMessageId));
          }
        }}>Remover da lista local</button>
      </div>)}
    </section>}
    {choosingStop&&!reauthRequired&&historyStatus==="ready"&&<section aria-label="Escolher resposta para interromper" className="grid gap-2 rounded-lg border border-slate-600 p-3 text-sm">
      <p>Qual resposta você quer interromper?</p>
      {!currentStop.length&&<p role="status">Não há mais respostas ativas.</p>}
      {currentStop.map(message=><button key={message.id} type="button" disabled={stoppingChat!==null}
        className="min-h-11 break-words rounded-lg border border-slate-600 px-2 text-left"
        onClick={()=>{setChoosingStop(false);void requestChatStop(message);}}>
        <span>Pedido {message.seq}: {(message.contentText??message.preview??"Mensagem").slice(0,90)}</span>
        <MessageTime createdAt={message.createdAt}/>
      </button>)}
      <button type="button" className="min-h-11 self-start underline" onClick={()=>setChoosingStop(false)}>Voltar sem interromper</button>
    </section>}
    {stopNotice&&!reauthRequired&&<p role="status" className="text-sm text-amber-200">{stopNotice}</p>}
    {!projectId&&!reauthRequired&&runnerSettings?.runnerEnabled&&<ChatRunnerControl plan={runnerSettings.runnerPlan} csrfToken={csrfToken}/>}
    {!projectId&&!reauthRequired&&!composerFiles.length&&<ReadSource draft={draft} key={sourceKey} busy={busy} form={messageFieldId+"-form"}/>}
    {!projectId&&!reauthRequired&&localDraftOffer&&<aside aria-label="Rascunho desta aba" className="mx-2 text-sm">
      <p>Há um rascunho nesta aba. Ele só será enviado se você tocar em Enviar.</p>
      <button type="button" className="mr-3 underline" disabled={busy} onClick={()=>{
        const merged=mergeOfflineIntoComposer(draft,localDraftOffer);
        if(merged===null){setError("O texto não cabe junto com o rascunho atual. Salve ou reduza o texto atual antes de importar.");return;}
        setDraft(merged);discardLocalDraft?.();document.getElementById(messageFieldId)?.focus();
      }}>Trazer para o editor</button>
      <button type="button" className="underline" onClick={discardLocalDraft}>Descartar rascunho desta aba</button>
    </aside>}
    <form id={messageFieldId+"-form"} onSubmit={e=>{dismiss(home);void submit(e);}} className="aion-composer">
      <div className="attachment-trigger" onKeyDown={e=>{if(e.key==="Escape"&&clipOpen){setClipOpen(false);clipTrigger.current?.focus();}}}>
        <button ref={clipTrigger} type="button" disabled={reauthRequired||!!projectId||uploadBusy||!privateUploadsEnabled} aria-label="Anexar arquivo"
          title={projectId?"Anexos no chat de projeto não estão disponíveis neste fluxo":!privateUploadsEnabled?"Armazenamento privado indisponível":undefined} aria-expanded={clipOpen}
          onClick={()=>setClipOpen(open=>!open)}><Icon name="plus"/></button>
        {clipOpen&&<div role="group" aria-label="Escolher origem do anexo" className="attachment-popover">
          <button type="button" onClick={()=>chooseAttachment("camera")}>Câmera</button>
          <button type="button" onClick={()=>chooseAttachment("photos")}>Fotos</button>
          <button type="button" onClick={()=>chooseAttachment("files")}>Arquivos</button>
          <button type="button" onClick={()=>chooseAttachment("advanced")}>Opções avançadas</button>
          <p className="text-xs">{composerFilesEnabled?"Fotos e câmera salvam um arquivo privado. Selecione um trecho verificado do documento para usar no chat.":"As opções abaixo guardam arquivos privados; anexar ao modelo está indisponível."}</p>
        </div>}
      </div>
      {!reauthRequired&&composerFiles.length>0&&<ul aria-label="Textos anexados ao próximo pedido" className="flex flex-wrap gap-2">
        {composerFiles.map(file=><li key={file.id} className="rounded-lg border border-slate-600 p-2">
          <span>{file.name}</span>{" "}<button type="button" disabled={busy} onClick={()=>setComposerFiles(files=>files.filter(item=>item.id!==file.id))}>Remover<span className="sr-only"> {file.name}</span></button>
        </li>)}
      </ul>}
      <label className="sr-only" htmlFor={messageFieldId}>Mensagem</label>
      <textarea data-testid="aion-message" id={messageFieldId} aria-describedby={!enabled?draftStatusId:undefined} placeholder={enabled?(latestCancellable?"Digite ou use “para”":"Sua mensagem…"):"Escreva um rascunho…"} rows={1} value={draft} disabled={busy} onChange={e=>setDraft(e.target.value)} className="aion-message-input"/>
      <div className="aion-composer-tools">
      {manualModes!==null&&!reauthRequired&&
        <div className="grid min-w-0">
          <select aria-label="Provedor" value={providerChoice??""} disabled={busy} onChange={e=>{
            setProviderChoice(parseChatProvider(e.target.value));setModelMode(null);setError("");
          }} className="aion-model-select">
            <option value="">Escolher provedor</option>
            <option value="gemini">Google</option>
            <option value="anthropic">Anthropic</option>
            <option value="openai">OpenAI</option>
          </select>
          <select aria-label="Nível e modelo" value={modelMode??""} disabled={busy||!providerChoice} onChange={e=>{
            const next=parseChatModelMode(e.target.value);
            if(next&&manualModes.includes(next)&&providerChoice&&CHAT_PROVIDER_LEVELS[providerChoice].some(([, ,mode])=>mode===next)){
              setModelMode(next);setError("");
            }
          }} className="aion-model-select">
            <option value="">Escolher nível</option>
            {providerChoice&&CHAT_PROVIDER_LEVELS[providerChoice].map(([level,label,mode])=><option key={mode} value={mode} disabled={!manualModes.includes(mode)}>
              {level} · {label}{manualModes.includes(mode)?"":" (indisponível)"}
            </option>)}
          </select>
        </div>}
      {!projectId&&<><button className="direct-photo" type="button" disabled={reauthRequired||uploadBusy||!privateUploadsEnabled} aria-label="Escolher foto" title="Guardar foto como arquivo privado; não é uma análise visual" onClick={()=>chooseAttachment("photos")}><Icon name="photo"/></button>
      <button className="direct-file" type="button" disabled={reauthRequired||uploadBusy||!privateUploadsEnabled} aria-label="Escolher arquivo" onClick={()=>chooseAttachment("files")}><Icon name="clip"/></button></>}
      <button type="button" disabled={!enabled||busy||!sttSupported} aria-pressed={listening} onClick={toggleMic} title={sttSupported?"O navegador ou sistema pode processar o áudio fora deste dispositivo. O AION recebe só o texto quando você enviar.":"Voz indisponível neste navegador — digite a mensagem"} className="rounded-lg border border-slate-600 p-2 disabled:opacity-50" aria-label={listening?"Parar gravação":"Falar"}><Icon name="mic"/></button>
      <button type="submit" disabled={busy||!draft.trim()||reauthRequired||(stopDraft?stoppingChat!==null:!enabled||needsModel||fileTransferBusy||outbox.length>=outboxLimit)} className="chat-send" aria-label={busy?"Enviando…":stopDraft?"Enviar comando de parada":"Enviar"}>{busy?"…":<Icon name="send"/>}</button>
      </div>
    </form>
  </section>;
}
