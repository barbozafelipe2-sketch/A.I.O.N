import {useRef,useState,type FormEvent} from "react";
import {z} from "zod";

const endpoint="/api/v1/skills/contracts/private-secret-scan", skillId="guardiao-de-segredo";
const statusSchema=z.object({skillId:z.literal(skillId),version:z.number().int().nonnegative(),approved:z.boolean(),
  sourceRef:z.string().nullable(),sourceSha256:z.string().regex(/^[a-f0-9]{64}$/).nullable(),handlerVersion:z.string()});
const summarySchema=z.object({
  totalFindings:z.number().int().nonnegative(),exportAllowed:z.literal(false),
  findings:z.array(z.object({category:z.enum(["PRIVATE_KEY","GITHUB_TOKEN","OPENAI_STYLE_KEY","BEARER_TOKEN","GENERIC_ASSIGNMENT"]),count:z.number().int().positive()}).strict()).max(5),
}).strict();
const errorText:Readonly<Record<string,string>>={
  REAUTH_REQUIRED:"Confirme seu login antes de usar o Guardião.",
  CSRF_INVALID:"Recarregue a página ou confirme seu login.",
  APPROVAL_CHANGED:"A aprovação mudou. Consulte o estado novamente.",
  SKILL_REVIEW_CHANGED:"A revisão mudou. Consulte o estado novamente.",
  RATE_LIMIT:"Limite de consultas atingido. Aguarde um minuto.",
  BODY_LIMIT:"Trecho grande demais para uma verificação.",
  NOT_FOUND:"Guardião indisponível neste ambiente.",
};

export function PrivateSecretScan({csrfToken}:{csrfToken:string}){
  const field=useRef<HTMLTextAreaElement>(null), flight=useRef(false);
  const [status,setStatus]=useState<z.infer<typeof statusSchema>|null>(null);
  const [result,setResult]=useState<z.infer<typeof summarySchema>|null>(null);
  const [busy,setBusy]=useState(false),[reviewed,setReviewed]=useState(false),[notice,setNotice]=useState("");
  async function request(body?:object){
    const res=await fetch(endpoint,{credentials:"same-origin",cache:"no-store",redirect:"error",
      ...(body?{method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrfToken},body:JSON.stringify(body)}:{})});
    const value=await res.json() as {data?:unknown;error?:{code?:string}};
    if(!res.ok||value.data===undefined)throw Error(value.error?.code??"UNAVAILABLE");
    return value.data;
  }
  async function action(work:()=>Promise<void>){
    if(flight.current)return;
    flight.current=true;setBusy(true);setNotice("");
    try{await work();}catch(e){
      const code=e instanceof Error?e.message:"";
      setNotice(Object.hasOwn(errorText,code)?errorText[code]!:"Guardião indisponível. Nenhum trecho será exibido.");
    }finally{flight.current=false;setBusy(false);}
  }
  async function refresh(){
    setReviewed(false);
    await action(async()=>setStatus(statusSchema.parse(await request())));
  }
  async function approve(){
    if(!reviewed||!status?.sourceRef||!status.sourceSha256)return;
    const {sourceRef,sourceSha256,handlerVersion,version}=status;
    await action(async()=>{
      await request({action:"APPROVE",skillId,expectedVersion:version,reviewed:true,sourceRef,sourceSha256,handlerVersion});
      setReviewed(false);setStatus(statusSchema.parse(await request()));
    });
  }
  async function scan(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const input=field.current;
    if(!status?.approved||!input||flight.current)return;
    const text=input.value;
    input.value="";setResult(null);
    if(!text.trim()){setNotice("Cole um trecho para verificar.");return;}
    const body={action:"EXECUTE",skillId,expectedVersion:status.version,requestId:crypto.randomUUID(),input:{text}};
    if(new TextEncoder().encode(JSON.stringify(body)).byteLength>4096){setNotice(errorText.BODY_LIMIT!);return;}
    await action(async()=>setResult(summarySchema.parse(await request(body))));
  }
  function toggle(open:boolean){
    if(open&&!status&&!flight.current)void refresh();
    if(!open){if(field.current)field.current.value="";setResult(null);}
  }
  return <details onToggle={e=>toggle(e.currentTarget.open)} className="rounded-lg border border-slate-600 p-2">
    <summary>Guardião de Segredos</summary>
    <p>Verificação privada, fora do chat e sem envio ao modelo. O resultado mostra só categorias e contagens. Não cole o texto na caixa de mensagem.</p>
    <button type="button" disabled={busy} onClick={()=>void refresh()}>Consultar aprovação</button>
    {notice&&<p role="status">{notice}</p>}
    {status&&!status.approved&&status.sourceRef&&status.sourceSha256&&<div>
      <p>Revise a origem antes de autorizar esta versão:</p>
      <p className="break-all"><code>{status.sourceRef}</code> · <code>{status.handlerVersion}</code></p>
      <p className="break-all">SHA-256: <code>{status.sourceSha256}</code></p>
      <label><input type="checkbox" checked={reviewed} disabled={busy} onChange={e=>setReviewed(e.target.checked)}/> Revisei esta versão</label>
      <button type="button" disabled={busy||!reviewed} onClick={()=>void approve()}>Autorizar Guardião</button>
    </div>}
    {status?.approved&&<form onSubmit={e=>void scan(e)} className="grid gap-2">
      <label htmlFor="aion-private-scanner">Trecho para verificar</label>
      <textarea id="aion-private-scanner" ref={field} rows={4} maxLength={4096} disabled={busy} required
        autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        className="rounded-lg border border-slate-600 bg-slate-900 p-2"/>
      <button type="submit" disabled={busy}>Verificar e limpar o campo</button>
    </form>}
    {result&&<div role="status">
      <p>Ocorrências: {result.totalFindings}</p>
      <ul>{result.findings.map(item=><li key={item.category}>{item.category}: {item.count}</li>)}</ul>
    </div>}
  </details>;
}
