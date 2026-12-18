import {productionQueueEnabled} from "../artifacts/flags.js";

// Classify only the submitted turn. Retrieved text cannot request an export.
export function requestsDocument(text:string){
  const turn=text.normalize("NFD").replace(/\p{M}/gu,"").toLowerCase().trim();
  if(/\b(nao|sem pdf|como (?:eu )?(?:faco|gerar|criar)|o que e|don't|do not|how to|without)\b/.test(turn))return false;
  const deliver=/\b(quero|preciso|gere|gera|gerar|faca|faz|cria|crie|monta|monte|prepare|prepara|entrega|entregue|manda|mande|exporta|exporte|transforma|transforme|converta|converte|escreva|produza|elabore|devolve|devolva|me da|me de|pesquise|audite|create|generate|make|write|send|give me|export)\b/;
  if(/^(?:(?:agora|entao) )?(?:em )?pdf(?: por favor)?[.!?]*$/.test(turn))return true;
  if(!deliver.test(turn))return false;
  if(/\bpdf\b/.test(turn))return !/\b(?:leia|analise|resuma|ler|resumir|extrair|revisar|analisar)\b.*\bpdf\b/.test(turn)||/\bem pdf\b/.test(turn);
  return /\b(relatorio|dossie|documento|estudo|guia|report)\b/.test(turn)&&
    /\b(completo|extenso|detalhado|aprofundado|revisado|paginas|capitulos|detailed|comprehensive)\b/.test(turn)&&
    !/\b(word|docx|pptx|markdown|texto puro|no chat)\b/.test(turn);
}

export function documentMissionEnabled(){
  return process.env.AION_F07_CHAT_EXPORT_ENABLED==="1"&&productionQueueEnabled();
}
