// This is a narrow public-information route, not a classifier for private context.
const explicit=/^(?:\/(?:web|buscar|pesquisar|search)\s+|(?:pesquis[ae]|busc[ae]|procur[ae]|search|look up|busca)\s+(?:(?:na internet|na web|online|the web for|on the web for|en internet)\s*[:,-]?\s*))/iu;
const publicTopic=/\b(?:eventos?|conciertos?|shows?|exposi(?:cao|coes)|restaurantes?|farmacias?|praias?|voos?|flights?|clima|weather|previsao|transito|traffic|cotacao|placar|noticias|news|events?|concerts?|restaurants?|forecast|horarios?|hours|score)\b/;
const fresh=/\b(?:hoje|amanha|agora|atual(?:mente|izado)?|neste fim de semana|esse fim de semana|today|tomorrow|now|latest|this weekend|hoy|manana|este fin de semana)\b/;
const question=/^(?:o que|que|quais?|qual|quanto|como|onde|quando|tem|ha|what|where|which|when|how|any|is|are|hay|donde|cuando|cual|diga|me (?:diz|diga)|lista|liste|mostra)\b/;
const activities=/\b(?:pra fazer|para fazer|acontecendo|things to do|going on|que hacer|esta pasando)\b/;
const privateOrInstruction=/\b(?:meus? (?:arquivos|dados|clientes|emails?|contatos|repositorios)|minhas? (?:mensagens|contas|senhas|reunioes)|my (?:files|emails?|contacts|passwords|repositories|account)|mis (?:archivos|correos|cuentas)|senha|password|api key|access token|secret key|localhost|ignore (?:as|todas|all|previous)|system prompt|me lembre|remind me)\b/;

export function publicSearchIntent(raw:string):string|null{
  const trimmed=raw.trim();
  if(!trimmed||trimmed.length>500||/[\n\r@]/.test(trimmed)||/https?:\/\/|www\.|\b\d{3}[ .-]\d{3}[ .-]\d{4}\b/i.test(trimmed))return null;
  const command=explicit.exec(trimmed);
  const query=command?trimmed.slice(command[0].length).trim():trimmed;
  const normalized=query.normalize("NFD").replace(/\p{M}/gu,"").toLowerCase();
  if(query.length<3||privateOrInstruction.test(normalized))return null;
  if(command)return query;
  return question.test(normalized)&&fresh.test(normalized)&&
    (activities.test(normalized)||publicTopic.test(normalized))?query:null;
}
