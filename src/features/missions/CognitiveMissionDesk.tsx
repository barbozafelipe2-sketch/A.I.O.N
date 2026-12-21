import {suggestMission} from "../../shared/contracts/automatic-tools";
import {listSchema,missionQueueLabels,missionRunnerLabels} from "../../shared/contracts/mission-catalog.js";
import {MissionFilters} from "./MissionFilters.js";
import {missionInGroup,missionPlanProgress,type MissionGroup} from "./mission-progress.js";
import {MissionBudgetPanel} from "./MissionBudgetPanel.js";
import {useEffect,useRef,useState,type FormEvent} from "react";
import {z} from "zod";
import {canControlCognitiveMission,cognitiveActions} from "../../shared/mission-controls.js";

const base="/api/v1/missions/cognitive";
const control="rounded-lg border border-slate-600 bg-slate-950 px-3 py-2 text-sm text-white disabled:opacity-50";
const field=control+" block w-full";
const id=z.string().uuid(),digest=z.string().regex(/^[a-f0-9]{64}$/);
const common=z.object({required:z.boolean(),input:z.unknown(),paramsHash:digest,id:id.optional(),nonce:digest.optional(),
  version:z.literal(1).optional(),expiresAt:z.number().optional(),maxCostMicrousd:z.number().nonnegative().optional()});
const detailSchema=z.object({id,title:z.string(),status:z.string(),reason_code:z.string().nullable(),
  deadline_at:z.string().datetime().nullable().optional(),priority:z.number().int().min(1).max(5).optional(),
  active_plan_version:z.number(),result_ref:z.string().nullable(),steps:z.array(z.object({
    id,step_key:z.string(),kind:z.string(),status:z.string(),output_ref:z.string().nullable(),approval:common.optional(),
    runner_wait:z.enum(["PROVIDER_RESULT_OR_COST","ACCEPTANCE_UNKNOWN"]).nullish()
  }))});
const proofSchema=z.object({kind:z.enum(["artifact","workspace_write","runner","image"]),operationId:id,paramsHash:digest,
  proofKind:z.enum(["PRIVATE_ARTIFACT_DIGEST","AUTHENTICATED_WORKSPACE_RECEIPT"]).optional(),
  actualMicrousd:z.number().int().nonnegative().safe().optional(),
  value:z.object({id:id.optional(),name:z.string().optional(),fileId:z.string().optional(),responseHash:digest.optional(),sha256:digest.optional(),
    jobId:z.string().max(200).optional(),pr:z.number().int().positive().optional(),sha:z.string().regex(/^[a-f0-9]{40}$/).optional(),
    resultBranch:z.string().max(200).optional(),checks:z.enum(["PASSED","FAILED","NOT_RUN"]).optional(),
    review:z.enum(["APPROVED","CHANGES_REQUESTED"]).optional(),
    providerState:z.enum(["done","error","cancelled","archived"]).optional(),billingReferenceHash:digest.optional(),
    reportedCost:z.object({billingReferenceHash:digest.optional()}).optional(),
    checkEvidence:z.object({workflowId:z.number().int().positive().safe(),runId:z.number().int().positive().safe(),
      attempt:z.number().int().positive().safe(),headSha:z.string().regex(/^[a-f0-9]{40}$/)}).optional()})});
const labels:Record<string,string>={QUEUED:"Na fila",RUNNING:"Em execução",WAITING_USER:"Aguardando você",WAITING_APPROVAL:"Aguardando aprovação",
  WAITING_EXTERNAL:"Aguardando ferramenta externa",WAITING_BUDGET:"Aguardando saldo",RETRY_SCHEDULED:"Nova tentativa agendada",
  RECONCILING:"Conferindo resultado, sem reexecutar",PAUSED:"Pausada",BLOCKED:"Bloqueada",PARTIAL:"Entrega parcial",
  FAILED:"Falhou",COMPLETED:"Concluída",CANCELLED:"Cancelada",DONE:"Registrada",READY:"Pronta",WAITING:"Aguardando"};
const label=(s:string)=>Object.hasOwn(labels,s)?labels[s]:"Estado não reconhecido";
class MissionError extends Error{constructor(readonly status:number,readonly code:string){super(code);}}
async function api(path:string,csrf:string,options:{body?:unknown;signal?:AbortSignal}={}){
  const res=await fetch(path,{signal:options.signal,cache:"no-store",credentials:"same-origin",...(options.body!==undefined?{
    method:"POST",headers:{"content-type":"application/json","x-csrf-token":csrf},body:JSON.stringify(options.body)}:{})});
  const payload:unknown=await res.json().catch(()=>null);
  if(!res.ok)throw new MissionError(res.status,z.object({error:z.object({code:z.string()})}).safeParse(payload).data?.error.code??"UNAVAILABLE");
  return z.object({data:z.unknown()}).parse(payload).data;
}
function message(error:unknown){
  if(error instanceof MissionError){
    if(error.code==="RUNNER_MODEL_REQUIRED")return "Escolha explicitamente um modelo do Runner configurado.";
    if(error.code==="RUNNER_OFF")return "Runner desligado nas Configurações. Nenhum trabalho foi iniciado.";
    if(error.code==="NETLIFY_AGENT_RUNNER_UNAVAILABLE")return "O Runner não está disponível neste ambiente. Nenhum novo trabalho foi iniciado.";
    if(error.code==="REAUTH_REQUIRED")return "Confirme sua conta com o Google e volte para atualizar a missão.";
    if(error.status===409||error.code==="INVALID_APPROVAL_NONCE")return "A missão ou a aprovação mudou. Atualize e confira os dados antes de tentar de novo.";
    if(error.status===401||error.status===403)return "Sua sessão não permite esta ação. Entre novamente para continuar.";
    if(error.status===503)return "A execução desta missão está indisponível. Nenhum início foi confirmado.";
    if(error.status===404)return "Missão indisponível ou fora da sua conta.";
    if(error.status===400)return "Confira os campos e tente novamente.";
  }
  return "Não foi possível confirmar a operação. Confira o estado da missão antes de tentar de novo.";
}
function proof(raw:string|null){
  if(!raw)return null;
  try{return proofSchema.safeParse(JSON.parse(raw)).data??null;}catch{return null;}
}

export function CognitiveMissionDesk({csrfToken}:{csrfToken:string}){
  const [catalog,setCatalog]=useState<z.infer<typeof listSchema>>();
  const [availability,setAvailability]=useState<"loading"|"off"|"ready"|"error">("loading");
  const [detail,setDetail]=useState<z.infer<typeof detailSchema>>();
  const [chosen,select]=useState(""),[lookup,setLookup]=useState(""),[revision,refresh]=useState(0);
  const [notice,setNotice]=useState(""),[busy,setBusy]=useState(false),[choice,setTool]=useState("auto");
  const [objectiveDraft,setObjectiveDraft]=useState("");
  const suggested=choice==="auto"?suggestMission(objectiveDraft):undefined;
  const available=suggested==="runner"?catalog?.runnerInApp:suggested&&catalog?.tools[suggested];
  const tool=choice==="auto"?(available&&suggested?suggested:"none"):choice;
  async function importObjective(file:File|undefined){
    if(!file)return;
    if(!/\.(txt|md)$/i.test(file.name)||file.size>262144){setNotice("Escolha um TXT ou Markdown de até 256 KiB.");return;}
    try{
      const text=new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
      if(!text.trim()||text.includes("\0"))throw Error("INVALID_SPEC");
      const combined=objectiveDraft.trim()?objectiveDraft+"\n\n"+text:text;
      if(new TextEncoder().encode(combined).byteLength>262144){setNotice("O texto combinado excede 256 KiB.");return;}
      setObjectiveDraft(combined);setNotice("Texto inserido no objetivo. Revise antes de registrar a missão.");
    }catch{setNotice("Não consegui abrir este arquivo como texto UTF-8.");}
  }
  const requestId=useRef<string|undefined>(undefined),mutating=useRef(false);
  const active=detail?.id===chosen?detail:undefined;
  const [group,setGroup]=useState<MissionGroup>("all");
  const visible=catalog?.items.filter(item=>missionInGroup(item.status,group))??[];
  const progress=missionPlanProgress(active?.steps??[]);
  useEffect(()=>{
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    void (async()=>{
      try{
        const list=listSchema.parse(await api(base,csrfToken,{signal:controller.signal}));
        if(controller.signal.aborted)return;
        setCatalog(list);setAvailability("ready");
        if(chosen){
          const info=detailSchema.parse(await api(base+"/"+chosen,csrfToken,{signal:controller.signal}));
          if(controller.signal.aborted)return;
          if(info.id!==chosen)throw Error("MISSION_SCOPE");
          setDetail(info);
          if(["QUEUED","RUNNING","WAITING_EXTERNAL","RECONCILING","WAITING_BUDGET"].includes(info.status))
            timer=setTimeout(()=>refresh(n=>n+1),30000);
        }
      }catch(error){
        if(controller.signal.aborted)return;
        setDetail(undefined);
        if(error instanceof MissionError&&error.status===404&&!chosen){setCatalog(undefined);setAvailability("off");}
        else if(error instanceof MissionError&&(error.status===401||error.status===403)){setCatalog(undefined);setAvailability("error");setNotice(message(error));}
        else if(chosen)setNotice(message(error));
        else{setCatalog(undefined);setAvailability("error");setNotice(message(error));}
      }
    })();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[chosen,revision,csrfToken]);
  function open(value:string){
    const parsed=id.safeParse(value.trim().toLowerCase());
    if(!parsed.success){setNotice("Informe um identificador de missão válido.");return;}
    setDetail(undefined);setNotice("");select(parsed.data);setLookup(parsed.data);refresh(n=>n+1);
  }
  async function send(path:string,body:unknown,success:(data:unknown)=>void){
    if(mutating.current)return;
    mutating.current=true;setBusy(true);setNotice("");
    try{success(await api(path,csrfToken,{body}));}catch(error){setNotice(message(error));}
    finally{mutating.current=false;setBusy(false);refresh(n=>n+1);}
  }
  function create(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(!catalog?.canQueue||!catalog.recentReauth)return;
    if(suggested&&!available){setNotice("A capacidade detectada está indisponível. Se quiser somente análise, selecione essa opção.");return;}
    const form=new FormData(event.currentTarget);
    const title=String(form.get("title")??"").trim(),objective=String(form.get("objective")??"").trim();
    if(new TextEncoder().encode(objective).byteLength>262144){setNotice("O objetivo excede 256 KiB em UTF-8.");return;}
    const criteria=String(form.get("criteria")??"").split("\n").map(x=>x.trim()).filter(Boolean);
    if(!title||!objective||!criteria.length||criteria.length>16||criteria.some(x=>x.length>500)){
      setNotice("Informe de 1 a 16 critérios, um por linha, com até 500 caracteres cada.");return;
    }
    if(tool==="artifact"&&!catalog.tools.artifact||tool==="docs"&&!catalog.tools.docs){setNotice("A capacidade escolhida ficou indisponível. Escolha outra antes de registrar.");return;}
    const tools=[];
    if(catalog.tools.artifact&&tool==="artifact"){
      const name=String(form.get("artifactName")??"").trim(),instruction=String(form.get("artifactInstruction")??"").trim();
      const format=z.enum(["pdf","docx","pptx","xlsx","zip","csv","json"]).safeParse(form.get("format"));
      if(!format.success||!instruction||!name.toLowerCase().endsWith("."+format.data)){setNotice("Use um nome com a extensão do arquivo escolhido.");return;}
      tools.push({kind:"artifact",format:format.data,name,instruction});
    }else if(tool==="drive"||tool==="sheets"){
      if(!catalog.tools[tool]){setNotice("Capacidade indisponível.");return;}
      const target=String(form.get("targetId")??"").trim(),label=String(form.get("targetLabel")??"").trim();
      const text=String(form.get("targetText")??"");
      if(!/^[A-Za-z0-9_-]{1,200}$/.test(target)||!label||!text.trim()){setNotice("Confira o destino e o conteúdo.");return;}
      if(tool==="drive")tools.push({kind:"workspace_write",input:{action:"drive.createText",folderId:target,name:label,text}});
      else{
        const values=text.replace(/\r?\n$/,"").split(/\r?\n/).map(row=>row.split("\t"));
        if(values.length>100||values.some(row=>row.length!==values[0]!.length||row.length>26||row.some(cell=>cell.length>4000))){
          setNotice("Use até 100 linhas com o mesmo número de colunas, até 26 colunas e 4.000 caracteres por célula.");return;
        }
        tools.push({kind:"workspace_write",input:{action:"sheets.appendRows",fileId:target,range:label,values}});
      }
    }else if(catalog.tools.docs&&tool==="docs"){
      const fileId=String(form.get("fileId")??"").trim(),text=String(form.get("appendText")??"");
      if(!/^[A-Za-z0-9_-]{1,200}$/.test(fileId)||!text.trim()){setNotice("Informe o ID do Google Doc e o texto exato.");return;}
      tools.push({kind:"workspace_write",input:{action:"docs.appendText",fileId,text}});
    }
    if(tool==="image"){
      const quote=catalog.tools.image;
      const nameStem=String(form.get("imageName")??"").trim(),prompt=String(form.get("imagePrompt")??"").trim();
      const original=String(form.get("imageOriginal")??"").trim().toLowerCase();
      if(!quote||!prompt||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(nameStem)){setNotice("Confira o nome e o prompt da imagem.");return;}
      if(original&&!/^[a-f0-9]{64}$/.test(original)){setNotice("O SHA-256 da imagem original precisa ter 64 caracteres hexadecimais.");return;}
      tools.push({kind:"image",nameStem,prompt,...quote,...(original?{original}:{})});
    }
    if(tool==="gmail"||tool==="calendar"||tool==="github"){
      if(!catalog.tools[tool]){setNotice("Capacidade indisponível.");return;}
      try{
        const title=String(form.get("externalTitle")??"").trim(),body=String(form.get("externalBody")??"");
        if(!title)throw Error("TITLE_REQUIRED");
        if(tool==="gmail"){
          const to=z.string().email().parse(String(form.get("externalTarget")??"").trim());
          if(!body.trim())throw Error("BODY_REQUIRED");
          tools.push({kind:"workspace_write",input:{action:"gmail.send",message:{to,subject:title,text:body}}});
        }else if(tool==="calendar"){
          const start=new Date(String(form.get("externalStart")??"")).toISOString();
          const end=new Date(String(form.get("externalEnd")??"")).toISOString();
          if(Date.parse(end)<=Date.parse(start))throw Error("TIME_ORDER");
          tools.push({kind:"workspace_write",input:{action:"calendar.create",event:{summary:title,start,end,...(body?{description:body}:{})}}});
        }else{
          const repo=String(form.get("externalTarget")??"").trim();
          if(!/^[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repo))throw Error("INVALID_REPO");
          tools.push({kind:"workspace_write",input:{action:"github.createIssue",repo,issue:{title,...(body?{body}:{})}}});
        }
      }catch{setNotice("Confira os campos da operação. O registro não envia e-mail, evento ou issue sem aprovação.");return;}
    }
    if(tool==="runner"){
      const target=catalog.runnerInApp;
      const branch=String(form.get("runnerBranch")??"").trim(),baseSha=String(form.get("runnerBaseSha")??"").trim().toLowerCase();
      const model=String(form.get("runnerModel")??"");
      const budget=String(form.get("runnerCeiling")??"").trim();
      const files=form.getAll("runnerFile").map(String);
      const ceiling=target?.maxCeiling===null?(target.initialReserve??0):/^[1-9]\d{0,14}$/.test(budget)?Number(budget):0;
      if(!target||!target.models?.includes(model)||!/^aion\/[a-z0-9-]{1,64}$/.test(branch)||!/^[a-f0-9]{40}$/.test(baseSha)||
        !Number.isSafeInteger(ceiling)||ceiling<1||(target.maxCeiling!==null&&ceiling>target.maxCeiling)||!files.length||!files.every(file=>target.allowedFiles.includes(file))){
        setNotice("Escolha o modelo e confira branch, SHA, arquivos e reserva do Runner.");return;
      }
      tools.push({kind:"runner",request:{repo:target.repo,model,branch,baseSha,files,objective,actions:["edit","open-pr"],ceiling}});
    }
    requestId.current??=crypto.randomUUID();
    const deadline=String(form.get("deadline")??"");
    const deadlineDate=deadline?new Date(deadline):null;
    if(deadlineDate&&(!Number.isFinite(deadlineDate.getTime())||deadlineDate.getTime()<=Date.now())){
      setNotice("Informe um prazo futuro ou deixe em branco.");return;
    }
    const priority=Number(form.get("priority")??3);
    void send(base,{priority,...(deadlineDate?{deadlineAt:deadlineDate.toISOString()}:{}),clientRequestId:requestId.current,title,objective,criteria,approve:true,...(tools.length?{tools,...(form.get("requiredTool")==="on"?{requiredToolIndexes:[0]}:{})}:{})},data=>{
      const taskId=z.object({taskId:id}).parse(data).taskId;
      open(taskId);requestId.current=undefined;setNotice("Missão registrada. Acompanhe o estado abaixo.");
    });
  }
  return <section aria-labelledby="cognitive-missions" className="space-y-4 rounded-xl border border-blue-900/80 bg-slate-950/70 p-4">
    <h3 className="font-semibold text-blue-100" id="cognitive-missions">Missões por objetivo</h3>
    <p className="text-sm text-slate-300">Defina um resultado e como conferir a entrega. Escritas externas exigem uma segunda decisão para os parâmetros exatos.</p>
    {availability==="loading"&&<p role="status">Consultando disponibilidade…</p>}
    {availability==="off"&&<p role="status" className="text-amber-300">Missões por objetivo não estão habilitadas neste ambiente.</p>}
    {notice&&<p role="status" className="text-amber-200">{notice}</p>}
    <button className={control} type="button" disabled={busy} onClick={()=>{setNotice("");refresh(n=>n+1);}}>Atualizar missões por objetivo</button>
    {catalog&&!catalog.canQueue&&<p role="status" className="text-amber-300">{catalog.queueBlockers?.length?
      catalog.queueBlockers.map(reason=>missionQueueLabels[reason]).join(" · ")+". Você ainda pode consultar suas missões.":
      "Novas missões indisponíveis. Você ainda pode consultar suas missões."}</p>}
    {!!catalog?.runnerBlockers?.length&&<div className="rounded-lg border border-blue-900 bg-slate-900 p-3 text-sm" role="status">
      {catalog.runnerBlockers.map(reason=><p key={reason}>{missionRunnerLabels[reason]}</p>)}
    </div>}
    {!catalog?.runnerBlockers?.length&&catalog?.runner?.state==="BLOCKED"&&<div className="rounded-lg border border-blue-900 bg-slate-900 p-3 text-sm">
      {catalog.runner.reason==="RUNNER_PROVIDER_CAP_UNAVAILABLE"&&<p role="status">O provedor não garante o teto de gasto por execução. Novos trabalhos automáticos estão bloqueados.</p>}
      {catalog.runner.reason==="NETLIFY_AGENT_RUNNER_UNAVAILABLE"&&<p role="status">O Runner automático está indisponível neste ambiente.</p>}
    </div>}
    {catalog&&!catalog.recentReauth&&<p className="text-sm text-slate-300">{catalog.canQueue?"Para iniciar uma missão ou decidir uma aprovação pendente, ":"Para aprovações que exigem confirmar sua identidade, "}<a className="text-blue-300 underline" href="/api/auth/google/start">entre novamente com o Google</a>.</p>}
    {catalog?.canQueue&&<form className="space-y-2" onChange={()=>{requestId.current=undefined;}} onSubmit={create}>
      <fieldset disabled={busy||!catalog.recentReauth} className="space-y-2">
        <legend className="font-medium">Nova missão</legend>
        <label className="block">Título<input className={field} maxLength={200} name="title" required/></label>
        <label className="block">Objetivo<textarea className={field} rows={5} maxLength={262144} name="objective" value={objectiveDraft} onChange={e=>setObjectiveDraft(e.target.value)} required/></label>
        <label className="block">Inserir texto de um TXT ou Markdown<input className={field} type="file" accept=".txt,.md,text/plain,text/markdown" disabled={busy} onChange={e=>{const chosen=e.target.files?.[0];e.target.value="";void importObjective(chosen)}}/></label>
        <small>Até 256 KiB de texto. O arquivo vira rascunho editável, sem envio automático.</small>
        <label className="block">Critérios de entrega, um por linha<textarea className={field} rows={3} maxLength={8016} name="criteria" required/></label>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="block">Prazo (opcional)<input type="datetime-local" name="deadline" className={field}/></label>
          <label className="block">Prioridade<select className={field} name="priority" defaultValue="3">
            <option value="1">Urgente</option><option value="2">Alta</option><option value="3">Normal</option><option value="4">Baixa</option><option value="5">Muito baixa</option>
          </select></label>
        </div>
        <p className="text-sm text-slate-300">Sem prazo, a missão respeita os limites de orçamento e as decisões de pausa ou cancelamento.</p>
        {(suggested||catalog.tools.artifact||catalog.tools.drive||catalog.tools.sheets||catalog.tools.docs||catalog.tools.gmail||catalog.tools.calendar||catalog.tools.github||catalog.tools.image||catalog.runnerInApp)&&<label className="block">Capacidade opcional<select className={field} value={choice} onChange={e=>setTool(e.target.value)}>
          <option value="auto">Automática{suggested?" · "+suggested+(available?"":" (indisponível)"):""}</option><option value="none">Apenas texto e análise</option>{catalog.tools.artifact&&<option value="artifact">Gerar arquivo privado</option>}{catalog.tools.drive&&<option value="drive">Criar arquivo de texto no Drive</option>}{catalog.tools.sheets&&<option value="sheets">Acrescentar linhas no Sheets</option>}{catalog.tools.docs&&<option value="docs">Acrescentar texto a um Google Doc</option>}{catalog.tools.gmail&&<option value="gmail">Enviar e-mail</option>}{catalog.tools.calendar&&<option value="calendar">Criar evento privado</option>}{catalog.tools.github&&<option value="github">Criar issue no GitHub</option>}{catalog.tools.image&&<option value="image">Gerar ou editar imagem privada</option>}{catalog.runnerInApp&&<option value="runner">Solicitar revisão de código no Runner</option>}
        </select></label>}
        {tool!=="none"&&<label className="block"><input type="checkbox" name="requiredTool"/> Exigir o resultado desta capacidade para concluir a missão</label>}
        {catalog.tools&&tool==="artifact"&&<div className="space-y-2">
          <label className="block">Formato<select className={field} name="format">{["pdf","docx","pptx","xlsx","zip","csv","json"].map(f=><option key={f}>{f}</option>)}</select></label>
          <label className="block">Nome do arquivo<input className={field} name="artifactName" maxLength={120} required/></label>
          <label className="block">Instrução do arquivo<textarea className={field} name="artifactInstruction" maxLength={2000} required/></label>
        </div>}
        {(tool==="drive"||tool==="sheets")&&<div key={tool} className="space-y-2">
          <label className="block">{tool==="drive"?"ID da pasta":"ID da planilha"}<input className={field} name="targetId" required maxLength={200}/></label>
          <label className="block">{tool==="drive"?"Nome do arquivo":"Intervalo em notação A1"}<input className={field} name="targetLabel" required maxLength={tool==="drive"?120:200}/></label>
          <label className="block">{tool==="drive"?"Texto do arquivo":"Cole as linhas com colunas separadas por tabulação"}<textarea className={field} name="targetText" maxLength={20000} required/></label>
        </div>}
        {catalog.tools&&tool==="docs"&&<div className="space-y-2">
          <label className="block">ID do Google Doc<input className={field} name="fileId" maxLength={200} required/></label>
          <label className="block">Texto exato a acrescentar<textarea className={field} name="appendText" maxLength={20000} required/></label>
          <p className="text-sm text-slate-300">Nenhuma escrita é autorizada pela criação. Revise a solicitação se ela for proposta.</p>
        </div>}
        {tool==="runner"&&catalog.runnerInApp&&<div className="space-y-2">
          <p className="text-sm">Repositório autorizado: <code>{catalog.runnerInApp.repo}</code>. A aprovação posterior vale para um único job. Não autoriza merge nem publicação em produção.</p>
          <label className="block">Modelo Worker<select className={field} name="runnerModel" required defaultValue="">
            <option value="" disabled>Escolher modelo</option>{(catalog.runnerInApp.models??[]).map(model=><option key={model} value={model}>{model.includes("sonnet")?"Min · Sonnet":model.includes("opus")?"Max · Opus":model}</option>)}
          </select></label>
          <label className="block">Branch-base<input className={field} name="runnerBranch" placeholder="aion/minha-revisao" maxLength={69} required/></label>
          <label className="block">SHA completo da base<input className={field} name="runnerBaseSha" minLength={40} maxLength={40} required/></label>
          <fieldset className="space-y-1"><legend>Arquivos permitidos</legend>{catalog.runnerInApp.allowedFiles.map(file=><label key={file} className="block"><input type="checkbox" name="runnerFile" value={file}/> <code>{file}</code></label>)}</fieldset>
          {catalog.runnerInApp.maxCeiling===null?<p className="text-sm text-slate-300">Sem teto financeiro interno. A reserva contábil é automática; a cobrança final depende do consumo real na Netlify.</p>:<><label className="block">Reserva de custo da execução (microdólares)<input className={field} name="runnerCeiling" inputMode="numeric" maxLength={15} required/></label>
          <p className="text-sm text-slate-300">1.000.000 microdólares = US$ 1. A Netlify pode cobrar mais do que a reserva. A cobrança final depende do consumo real.</p></>}
        </div>}
        {tool==="image"&&catalog.tools.image&&<div className="space-y-2"><label className="block">Nome da imagem<input className={field} name="imageName" maxLength={100} required/></label><label className="block">Prompt exato<textarea className={field} name="imagePrompt" maxLength={8000} required/></label><label className="block">SHA-256 da imagem existente (opcional; preencher transforma em edição)<input className={field} name="imageOriginal" maxLength={64}/></label><p className="text-sm">Cotação estimada: {catalog.tools.image.ceiling} microdólares. Aprovação posterior obrigatória.</p></div>}
        {(tool==="gmail"||tool==="calendar"||tool==="github")&&<div className="space-y-2">
          {tool==="gmail"&&<label className="block">Destinatário<input className={field} name="externalTarget" type="email" maxLength={254} required/></label>}
          {tool==="github"&&<label className="block">Repositório (dono/repo)<input className={field} name="externalTarget" maxLength={201} required/></label>}
          <label className="block">{tool==="gmail"?"Assunto":"Título"}<input className={field} name="externalTitle" maxLength={tool==="github"?256:998} required/></label>
          <label className="block">{tool==="gmail"?"Mensagem":"Descrição"}<textarea className={field} name="externalBody" maxLength={tool==="calendar"?8192:16384} required={tool==="gmail"}/></label>
          {tool==="calendar"&&<><label className="block">Início (horário deste dispositivo)<input className={field} type="datetime-local" name="externalStart" required/></label>
          <label className="block">Fim (horário deste dispositivo)<input className={field} type="datetime-local" name="externalEnd" required/></label></>}
          <p className="text-sm text-slate-300">Revise os dados. O efeito requer uma aprovação específica posterior.</p>
        </div>}
        <label className="block"><input type="checkbox" required/> Autorizo o planejamento com o orçamento já configurado.</label>
        <button className={control}>Registrar missão</button>
      </fieldset>
    </form>}
    {catalog&&<div className="space-y-2">
      <h4 className="font-medium">Missões recentes</h4>
      <p className="text-sm text-slate-300">Os filtros se aplicam às últimas 20 missões retornadas. Para uma mais antiga, consulte pelo identificador.</p>
      <MissionFilters value={group} onChange={setGroup} items={catalog.items} disabled={busy}/>
      {!catalog.items.length&&<p className="text-sm text-slate-300">Nenhuma missão por objetivo registrada.</p>}
      {catalog.items.length>0&&!visible.length&&<p role="status">Nenhuma missão recente neste filtro.</p>}
      <ul className="space-y-1">{visible.map(item=><li key={item.id}><button className={control+" w-full text-left"} type="button" disabled={busy} aria-pressed={chosen===item.id}
        onClick={()=>open(item.id)}>{item.title} · {label(item.status)}</button></li>)}</ul>
      <form className="flex flex-wrap items-end gap-2" onSubmit={e=>{e.preventDefault();open(lookup);}}>
        <label>Consultar por identificador<input className={field} value={lookup} disabled={busy} onChange={e=>setLookup(e.target.value)} maxLength={36} autoComplete="off" required/></label>
        <button className={control} disabled={busy}>Consultar</button>
      </form>
    </div>}
    {active&&<section aria-label="Detalhes da missão por objetivo" className="space-y-3">
      <div aria-live="polite"><h4 className="font-semibold">{active.title}</h4>
        <p>{active.status==="RUNNING"&&active.steps.some(step=>step.kind==="TOOL"&&step.status==="RUNNING")?"Ferramenta em execução":label(active.status)} · Plano {active.active_plan_version}</p>
        {active.deadline_at!==undefined&&<p className="text-sm">{active.deadline_at?"Prazo: "+new Date(active.deadline_at).toLocaleString():"Sem prazo definido"}{active.priority?" · Prioridade "+active.priority+"/5":""}</p>}
        {progress.total>0?<p>{progress.recorded} de {progress.total} etapas registradas no plano vigente.</p>:<p>Este plano ainda não tem etapas para contar.</p>}
        <MissionBudgetPanel key={active.id} missionId={active.id} csrfToken={csrfToken}/>
        {active.status==="WAITING_BUDGET"&&<p className="text-amber-200">Aguardando saldo. A recuperação verifica o orçamento antes de retomar.</p>}
        {active.reason_code==="RUNNER_OFF"&&<p className="text-amber-200">O Runner está desligado nas Configurações.</p>}
        {active.reason_code==="RUNNER_PROVIDER_CAP_UNAVAILABLE"&&<p className="text-amber-200">O AION não enviou um novo job: o transporte autorizado ou o limite de gasto do provedor não pôde ser confirmado.</p>}
        {active.reason_code==="RUNNER_STOP_CONFIRMED_COST_PENDING"&&<p className="text-amber-200">O provedor confirmou o encerramento do job. A cobrança ainda não foi conciliada; o valor não foi presumido como zero.</p>}
        {active.reason_code==="RUNNER_TERMINAL_COST_RECONCILED"&&<p className="text-amber-200">Custo conciliado. O encerramento do job não comprova uma entrega de código.</p>}
        {active.reason_code==="RUNNER_BUDGET_OVERRUN"&&<p className="text-amber-200">O custo confirmado excedeu a reserva. Novos disparos foram bloqueados; o resultado não foi aceito como concluído.</p>}
        {active.reason_code==="NETLIFY_AGENT_RUNNER_UNAVAILABLE"&&<p className="text-amber-200">Execução de código indisponível no AION. Nenhum novo trabalho de programação foi enviado.</p>}
        {active.status==="RECONCILING"&&<p className="text-amber-200">O resultado ainda não foi confirmado. O efeito não será repetido automaticamente.</p>}
        {active.result_ref&&<p className="text-sm text-slate-300">Resultado registrado no chat principal. Referência: <code>{active.result_ref}</code></p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {cognitiveActions.filter(action=>canControlCognitiveMission(action,active.status,active.reason_code)).map(action=><button className={control} type="button" key={action} disabled={busy}
          onClick={()=>{if(action==="cancel"&&!window.confirm("Cancelar esta missão? Um efeito já iniciado ainda pode precisar de reconciliação."))return;
            void send(base+"/"+active.id+"/"+action,{},()=>setNotice("Solicitação registrada. Consulte o estado atualizado."));}}>{({pause:"Pausar",resume:"Retomar",cancel:"Cancelar"})[action]}</button>)}
      </div>
      <ol className="space-y-2">{active.steps.map(step=>{
        const recorded=step.kind==="TOOL"&&step.status==="DONE"?proof(step.output_ref):null;
        const pending=active.status==="WAITING_APPROVAL"?step.approval:undefined;
        const usable=pending?.id&&pending.nonce&&pending.version&&pending.expiresAt!==undefined&&pending.expiresAt>Date.now();
        return <li key={step.id} className="space-y-2 rounded-lg border border-slate-700 p-3">
          <p>{step.step_key} · {step.runner_wait==="PROVIDER_RESULT_OR_COST"?label("WAITING_EXTERNAL"):label(step.status)}</p>
          {step.runner_wait==="PROVIDER_RESULT_OR_COST"&&<p className="text-sm text-amber-200">A Netlify aceitou o job. O AION aguarda o resultado e o recibo de custo, sem reenviar.</p>}
          {step.runner_wait==="ACCEPTANCE_UNKNOWN"&&<p className="text-sm text-amber-200">Ainda não há confirmação de que a Netlify aceitou o job. O AION tenta recuperar o registro, sem reenviar.</p>}
          {recorded&&<div className="text-sm text-slate-300">
            <p>{recorded.proofKind==="PRIVATE_ARTIFACT_DIGEST"?"Recibo registrado: arquivo privado verificado por digest":
              recorded.proofKind==="AUTHENTICATED_WORKSPACE_RECEIPT"?"Recibo autenticado registrado; não verifica o conteúdo externo final":"Recibo histórico registrado."}</p>
            <p>Operação: <code>{recorded.operationId}</code></p>
            {recorded.kind==="runner"&&recorded.value.jobId&&<div>
              <p>Job Netlify: <code>{recorded.value.jobId}</code>{recorded.value.pr?<> · PR #{recorded.value.pr}</>:null}</p>
              {recorded.value.resultBranch&&<p>Branch de resultado: <code>{recorded.value.resultBranch}</code></p>}
              {recorded.value.sha&&<p className="break-all">Commit verificado: <code>{recorded.value.sha}</code></p>}
              {recorded.value.providerState?<p>O provedor registrou o job como {({done:"encerrado",error:"falho",cancelled:"cancelado",archived:"arquivado"})[recorded.value.providerState]}. Este comprovante é financeiro; não valida um PR nem uma entrega.</p>:<>
                <p>Verificações: {recorded.value.checks==="NOT_RUN"?"não executadas":
                  recorded.value.checkEvidence?.headSha===recorded.value.sha&&recorded.value.checkEvidence?
                    recorded.value.checks==="PASSED"?"passaram no SHA exato":recorded.value.checks==="FAILED"?"não passaram no SHA exato":"sem veredito":"sem comprovante do SHA exato"}
                  {" · revisão de escopo: "}{recorded.value.review==="APPROVED"?"aprovada":recorded.value.review==="CHANGES_REQUESTED"?"alterações necessárias":"sem evidência"}.</p>
                {recorded.value.checkEvidence&&<p>GitHub Actions: execução #{recorded.value.checkEvidence.runId}, tentativa {recorded.value.checkEvidence.attempt}.</p>}
              </>}
              {(recorded.value.billingReferenceHash??recorded.value.reportedCost?.billingReferenceHash)&&<p className="break-all">Hash da referência de cobrança: <code>{recorded.value.billingReferenceHash??recorded.value.reportedCost?.billingReferenceHash}</code></p>}
              {recorded.actualMicrousd!==undefined&&<p>Custo contabilizado: {recorded.actualMicrousd} microdólares.</p>}
            </div>}
            {(recorded.value.name||recorded.value.fileId)&&<p>Resultado: {recorded.value.name??recorded.value.fileId}</p>}
            {(recorded.value.sha256||recorded.value.responseHash)&&<code className="break-all">{recorded.value.sha256??recorded.value.responseHash}</code>}
          </div>}
          {pending?.required&&<div className="space-y-2">
            <h5 className="font-medium text-blue-200">Confira ação, destino e conteúdo</h5>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-slate-900 p-2 text-xs">{JSON.stringify(pending.input,null,2)}</pre>
            <p className="break-all text-xs text-slate-300">Hash dos parâmetros: {pending.paramsHash}</p>
            {pending.maxCostMicrousd!==undefined&&<p className="text-sm">Reserva desta autorização: {pending.maxCostMicrousd} microdólar(es).</p>}
            {!usable&&<p className="text-sm text-amber-200">Aprovação indisponível ou vencida. Confirme sua sessão e atualize.</p>}
            {usable&&(["approve","deny"] as const).map(decision=><button className={control+" mr-2"} type="button" key={decision} disabled={busy}
              onClick={()=>{if(!pending.id||!pending.nonce||!pending.version||!pending.expiresAt||pending.expiresAt<=Date.now())return;
                if(!window.confirm(decision==="approve"?"Autorizar exatamente a ação, o destino e o conteúdo mostrados?":"Recusar esta ação externa?"))return;
                void send("/api/v1/approvals/"+pending.id+"/decision",{taskId:active.id,stepId:step.id,paramsHash:pending.paramsHash,
                  nonce:pending.nonce,expectedVersion:pending.version,decision},()=>{setDetail(undefined);setNotice(decision==="approve"?"Aprovação registrada; não é confirmação de execução.":"Ação recusada.");});
              }}>{decision==="approve"?"Autorizar uma vez":"Recusar"}</button>)}
          </div>}
        </li>;
      })}</ol>
    </section>}
  </section>;
}
