import {useEffect,useRef,useState} from "react";
import {z} from "zod";

const path="/api/v1/notifications/web-push",key="aion.push.device.v1";
const uuid=z.string().uuid();
const state=z.object({data:z.object({available:z.boolean(),publicKey:z.string().nullable(),registered:z.boolean()})});
const ack=z.object({data:z.object({registered:z.boolean()})});
const style="rounded border border-slate-500 px-2 py-1 text-sm text-white disabled:opacity-50";
const readId=()=>{try{return uuid.safeParse(localStorage.getItem(key)).data;}catch{return undefined;}};
const bytes=(value:string)=>Uint8Array.from(atob(value.replace(/-/g,"+").replace(/_/g,"/")+"=".repeat((4-value.length%4)%4)),c=>c.charCodeAt(0));
async function api(csrf:string,device?:string,body?:object,signal?:AbortSignal){
  const response=await fetch(path+(body===undefined&&device?"?device="+device:""),{credentials:"same-origin",cache:"no-store",signal:signal?AbortSignal.any([signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000),
    ...(body?{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrf},body:JSON.stringify(body)}:{})});
  if(!response.ok)throw Error("WEB_PUSH_UNAVAILABLE");
  return response.json() as Promise<unknown>;
}
const supported=()=>typeof Notification!=="undefined"&&typeof PushManager!=="undefined"&&"serviceWorker" in navigator;

export function WebPushConsent({csrfToken}:{csrfToken:string}){
  const [config,setConfig]=useState<z.infer<typeof state>["data"]>(),[notice,setNotice]=useState(""),[busy,setBusy]=useState(false),[refresh,bump]=useState(0),[localReady,setLocalReady]=useState(false);
  const mutating=useRef(false);
  useEffect(()=>{
    const c=new AbortController();
    void api(csrfToken,readId(),undefined,c.signal).then(result=>{
      if(c.signal.aborted)return;
      const current=state.parse(result).data;
      setConfig(current);
      setLocalReady(false);
      if(current.available&&current.publicKey&&supported()&&Notification.permission==="granted"){
        void navigator.serviceWorker.getRegistration("/").then(async worker=>{
          const sub=await worker?.pushManager.getSubscription();
          const actual=sub?.options.applicationServerKey,expected=bytes(current.publicKey!);
          if(!c.signal.aborted)setLocalReady(!!actual&&new Uint8Array(actual).length===expected.length&&new Uint8Array(actual).every((x,i)=>x===expected[i]));
        }).catch(()=>undefined);
      }
    }).catch(()=>{if(!c.signal.aborted)setConfig(undefined);});
    return ()=>c.abort();
  },[csrfToken,refresh]);
  async function change(on:boolean){
    if(mutating.current)return;
    mutating.current=true;setBusy(true);setNotice("");
    try{
      let device=readId();
      if(on){
        if(!config?.available||!config.publicKey||!supported())throw Error("PUSH_UNAVAILABLE");
        if(Notification.permission==="denied"){setNotice("As notificações estão bloqueadas nas permissões do navegador.");return;}
        // Only this click can invoke the browser's own consent prompt.
        if(await Notification.requestPermission()!=="granted"){setNotice("Permissão não concedida. Notificações internas continuam disponíveis.");return;}
        const worker=await navigator.serviceWorker.getRegistration("/");
        if(!worker?.active){setNotice("Abra o app instalado e atualize antes de ativar os avisos.");return;}
        const expected=bytes(config.publicKey);
        if(expected.length!==65||expected[0]!==4)throw Error("PUSH_KEY_INVALID");
        let subscription=await worker.pushManager.getSubscription();
        if(subscription){
          const actual=subscription.options.applicationServerKey;
          if(!actual||new Uint8Array(actual).length!==expected.length||!new Uint8Array(actual).every((x,i)=>x===expected[i])){
            setNotice("O navegador tem uma assinatura anterior. Desative neste aparelho antes de ativar de novo.");return;
          }
        }else subscription=await worker.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:expected});
        device??=crypto.randomUUID();
        localStorage.setItem(key,device);
        if(!ack.parse(await api(csrfToken,undefined,{action:"REGISTER",deviceId:device,endpoint:subscription.endpoint,consent:true})).data.registered)
          throw Error("PUSH_REGISTRATION_UNCONFIRMED");
        setNotice("Avisos genéricos autorizados neste aparelho para esta sessão.");
      }else{
        let confirmed=!device,subscriptionRemoved=false;
        try{
          if(device)confirmed=!ack.parse(await api(csrfToken,undefined,{action:"REVOKE",deviceId:device})).data.registered;
        }finally{
          if(supported()){
            const worker=await navigator.serviceWorker.getRegistration("/");
            const current=await worker?.pushManager.getSubscription();
            subscriptionRemoved=!current||await current.unsubscribe();
          }
        }
        setNotice(confirmed?"Envio desativado para este aparelho.":subscriptionRemoved?"Assinatura removida do navegador. Não foi possível confirmar a revogação no servidor.":"Não foi possível confirmar a desativação.");
      }
    }catch{setNotice(on?"A ativação não foi confirmada. O canal interno continua disponível.":"Não foi possível confirmar a revogação. Confira a permissão deste navegador.");}
    finally{mutating.current=false;setBusy(false);bump(n=>n+1);}
  }
  return <section aria-label="Avisos neste aparelho" className="my-3 space-y-2 rounded border border-slate-700 p-3">
    <p className="font-medium">Avisos neste aparelho</p>
    <p className="text-sm text-slate-300">O aviso não inclui conteúdo. Habilite também a preferência de push em Configurações; os detalhes ficam na sua conta.</p>
    {config?.available&&supported()&&(!config.registered||!localReady)&&<button type="button" className={style} disabled={busy} onClick={()=>void change(true)}>{config.registered?"Revalidar avisos":"Autorizar avisos"}</button>}
    {(config?.registered||readId()!==undefined)&&<button type="button" className={style} disabled={busy} onClick={()=>void change(false)}>Desativar neste aparelho</button>}
    {config?.available&&!supported()&&<p className="text-sm">Este navegador não oferece Web Push. No iPhone, abra o AION instalado na tela inicial.</p>}
    {config?.available===false&&!config.registered&&<p className="text-sm">Envio externo desativado neste ambiente.</p>}
    {config?.registered&&<p className="text-sm">{localReady?"Aparelho registrado para a sessão atual. Isso não comprova entrega.":"Registro no servidor encontrado, mas a permissão ou assinatura local precisa ser revalidada."}</p>}
    {notice&&<p role="status" className="text-sm text-amber-200">{notice}</p>}
  </section>;
}
