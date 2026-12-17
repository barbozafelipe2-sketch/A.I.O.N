/** Distinguish a command from a sentence starting with the preposition "para". */
export function chatStopCommand(text:string):"LATEST"|"CHOOSE"|null{
  const command=text.trim();
  if(/^(para|pare|parar)[.!?]?$/iu.test(command))return "LATEST";
  if(/^(?:para|pare|parar)\s+de\s+(?:fazer|responder|processar|executar|analisar|gerar|rodar)\s+[^\r\n]+$/iu.test(command))return "CHOOSE";
  if(specificChatStopSeq(command)!==null)return "CHOOSE";
  if(/^(?:pare|parar|cancele|interrompa)\s+(?:a mensagem|a resposta|o pedido|a execução)(?:[.!?]?|\s+[^\r\n]+)$/iu.test(command))return "CHOOSE";
  return null;
}

/** Exact number is safe to match; natural-language references require a
 * selection rather than guessing from private message wording. */
export function specificChatStopSeq(text:string):number|null{
  const match=/^(?:para|pare|parar|cancele|interrompa)\s+(?:o pedido|a mensagem|a resposta|a execução)\s+(?:#|n[º°]\s*)?([1-9]\d{0,8})[.!?]?$/iu.exec(text.trim());
  return match?Number(match[1]):null;
}

/** A terminal latest request never redirects bare "para" to an earlier task. */
export function latestChatRequest<T extends {role:string;seq:number}>(messages:readonly T[]):T|undefined{
  let latest:T|undefined;
  for(const message of messages)if(message.role==="USER"&&(!latest||message.seq>latest.seq))latest=message;
  return latest;
}

/** Avoid treating delivery or recovery as a live generation. */
export function mobileChatStatus(status:string,stopRequested:boolean,reason?:string|null):string|null{
  if(stopRequested&&["QUEUED","RUNNING","RECONCILING","WAITING_BUDGET","PAUSED"].includes(status))return "Parando…";
  if(reason==="CHAT_RESPONSE_UNAVAILABLE"&&status==="PARTIAL")return "Resposta indisponível";
  switch(status){
    case "QUEUED":case "RECEIVED":case "RETRY_SCHEDULED":return "Aguardando resposta";
    case "RUNNING":case "STREAMING":return "Respondendo";
    case "RECONCILING":return "Verificando resposta";
    case "WAITING_BUDGET":return "Aguardando orçamento";
    case "WAITING_APPROVAL":return "Aguardando sua aprovação";
    case "WAITING_EXTERNAL":return "Aguardando serviço";
    case "PARTIAL":return "Resposta incompleta";
    case "BLOCKED":case "FAILED":case "ERROR":return "Não foi possível responder";
    case "CANCELLED":return "Interrompida";
    case "PAUSED":return "Pausada";
    default:return null;
  }
}
