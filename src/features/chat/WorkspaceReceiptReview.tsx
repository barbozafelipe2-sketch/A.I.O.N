import {useRef,useState,type FormEvent} from "react";
import {z} from "zod";

const status=z.object({data:z.object({state:z.string(),receipt:z.object({fileId:z.string().optional(),responseHash:z.string().regex(/^[a-f0-9]{64}$/)}).nullable().optional()})});
const operation=z.string().uuid();
const workspaceId=z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const url="/api/v1/integrations/write";
export function WorkspaceReceiptReview({csrfToken}:{csrfToken:string}){
  const [id,setId]=useState(""),[folder,setFolder]=useState(""),[name,setName]=useState(""),[text,setText]=useState("");
  const [reconcile,setReconcile]=useState(false),[busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  const [receipt,setReceipt]=useState<z.infer<typeof status>["data"]>();
  const flight=useRef(false);
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const ref=operation.safeParse(id.trim());
    if(!ref.success||flight.current)return;
    const input={action:"drive.createText",folderId:folder.trim(),name:name.trim(),text};
    if(reconcile&&(!workspaceId.safeParse(input.folderId).success||!input.name||input.name.length>120||!input.text||input.text.length>20000||input.text.includes(String.fromCharCode(0))))return;
    flight.current=true;setBusy(true);setReceipt(undefined);setNotice("");
    try{
      const response=await fetch(url,{method:"POST",cache:"no-store",credentials:"same-origin",redirect:"error",
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify(reconcile?{command:"reconcileDrive",operationId:ref.data,input}:{command:"status",operationId:ref.data})});
      const payload:unknown=await response.json().catch(()=>null);
      if(!response.ok){
        const err=z.object({error:z.object({code:z.string()})}).safeParse(payload).data?.error.code;
        setNotice(err==="REAUTH_REQUIRED"?"Confirme sua conta com o Google e consulte novamente.":response.status===404?
          "Operação não encontrada nesta conta.":"Não foi possível confirmar o resultado. Nenhuma escrita foi solicitada.");
        return;
      }
      setReceipt(status.parse(payload).data);
      setText("");
    }catch{setNotice("Não foi possível confirmar o resultado. Nenhuma escrita foi solicitada.");}
    finally{flight.current=false;setBusy(false);}
  }
  const file=workspaceId.safeParse(receipt?.receipt?.fileId);
  return <details className="rounded border border-slate-600 p-2">
    <summary>Consultar recibo de uma operação Workspace</summary>
    <p>Consulta somente leitura. Uma gravação incerta nunca é repetida por este formulário.</p>
    <form className="grid gap-2" onSubmit={submit}>
      <label>ID da operação <input value={id} required maxLength={36} onChange={e=>{setId(e.target.value);setReceipt(undefined);}}/></label>
      <label><input type="checkbox" checked={reconcile} onChange={e=>{setReconcile(e.target.checked);setReceipt(undefined);setText("");}}/> Conferir no Drive a criação de um arquivo de texto</label>
      {reconcile&&<>
        <label>ID da pasta original <input value={folder} required maxLength={200} onChange={e=>setFolder(e.target.value)}/></label>
        <label>Nome exato <input value={name} required maxLength={120} onChange={e=>setName(e.target.value)}/></label>
        <label>Texto original exato <textarea value={text} required maxLength={20000} onChange={e=>setText(e.target.value)}/></label>
      </>}
      <button type="submit" disabled={busy}>{busy?"Consultando…":reconcile?"Conferir leitura no Drive":"Consultar estado local"}</button>
    </form>
    {notice&&<p role="status">{notice}</p>}
    {receipt&&<p role="status">{receipt.state==="CONFIRMED"?"Recibo confirmado.":receipt.state==="PENDING"||receipt.state==="UNCERTAIN"?
      "Resultado ainda não comprovado. Nenhuma repetição foi autorizada.":"Não há confirmação de gravação."}
      {reconcile&&receipt.state==="CONFIRMED"&&file.success&&<> <a href={"https://drive.google.com/open?id="+file.data} target="_blank" rel="noreferrer">Abrir arquivo conferido no Drive</a></>}
    </p>}
  </details>;
}
