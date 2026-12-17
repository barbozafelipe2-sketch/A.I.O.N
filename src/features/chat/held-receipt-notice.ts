export function heldReceiptNotice(outcome:string){
  switch(outcome){
    case "RECEIPT_PROCESSED":return "O recibo anterior foi processado. A fila segue no processamento normal.";
    case "COST_RECEIPT_PROCESSED":return "A cobrança anterior foi conciliada, mas não havia resposta recuperável. Nenhuma mensagem foi reenviada.";
    case "WORKER_LEASE_ACTIVE":return "A execução anterior ainda está ativa. Nenhuma mensagem foi reenviada.";
    case "RECEIPT_REVIEW_REQUIRED":return "Ainda não há recibo suficiente para recuperar a resposta anterior. Nenhuma mensagem foi reenviada.";
    case "DISPATCH_PAUSED":return "O processamento está pausado. Nenhuma mensagem foi reenviada.";
    case "LOCK_FREE":return "A trava já está livre. A fila segue no processamento normal.";
    default:return "A recuperação não foi confirmada. Nenhuma mensagem foi reenviada.";
  }
}
