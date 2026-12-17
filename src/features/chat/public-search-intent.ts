// This is a narrow public-information route, not a classifier for private context.
const explicit=/^\/(?:web|buscar|pesquisar|search)\s+/iu;
const webCommand=/^(?:pesquis(?:ar|e|a)|busc(?:ar|a|e)|busque|procur(?:ar|a|e)|search|look up|investiga)\s+(?:na (?:web|internet)|online|(?:the web|on the web) for|en (?:internet|la web))(?=\s|[:,-]|$)\s*[:,-]?\s*/iu;
const publicTopic=/\b(?:eventos?|tiempo|vuelos?|pronostico|resultados deportivos|conciertos?|shows?|exposi(?:cao|coes)|restaurantes?|farmacias?|praias?|voos?|flights?|clima|weather|previsao|transito|traffic|cotacao|placar|noticias|news|events?|concerts?|restaurants?|forecast|horarios?|hours|score)\b/;
const fresh=/\b(?:hoje|esta noite|tonight|esta noche|ahora|amanha|agora|atual(?:mente|izado)?|neste fim de semana|esse fim de semana|today|tomorrow|now|latest|this weekend|hoy|manana|este fin de semana)\b/;
const question=/^(?:o que|whats|cuales|que|quais?|qual|quanto|como|onde|quando|tem|ha|what|where|which|when|how|any|is|are|hay|donde|cuando|cual|diga|me (?:diz|diga)|lista|liste|mostra)\b/;
const activities=/\b(?:pra fazer|para fazer|acontecendo|things to do|going on|que hacer|esta pasando)\b/;
const privateOrInstruction=/\b(?:meus? (?:arquivos|dados|clientes|emails?|contatos|repositorios)|minhas? (?:mensagens|contas|senhas|reunioes)|my (?:files|emails?|contacts|passwords|repositories|account)|mis (?:archivos|correos|cuentas)|senha|password|api key|access token|secret key|localhost|ignore (?:as|todas|all|previous)|system prompt|me lembre|remind me)\b/;

export function publicSearchIntent(raw:string):string|null{
  const trimmed=raw.trim();
  if(!trimmed||trimmed.length>500||/[\n\r@]/.test(trimmed)||/https?:\/\/|www\.|\b\d{3}[ .-]\d{3}[ .-]\d{4}\b/i.test(trimmed))return null;
  const command=explicit.exec(trimmed)??webCommand.exec(trimmed);
  const query=command?trimmed.slice(command[0].length).trim():trimmed;
  const normalized=query.normalize("NFKD").replace(/\p{M}/gu,"").toLowerCase();
  // The server also runs this guard. Never treat a mixed tool request as a public search.
  const sensitive=/\b(?:meus?|minhas?|nossos?|nossas?|my|our|mis?|nuestros?|nuestras?|privad[oa]s?|private|confidential|confidencial|contrasena|tokens?|bearer|chave de api|cpf|ssn|passwords?|passcode|api[_ -]?key|secret|anexos?|adjuntos?|attachments?|repositorios?|repository|inbox|gmail|drive|calendar|agenda|prontuario|medical records?)\b/;
  const mixed=/\b(?:envie|enviar|manda|mande|send|envia|publique|publish|commit|corrija|edite|delete|apague|salve|save|crie|gere|generate|create|pdf|docx|xlsx|pptx)\b/;
  if(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(query)||sensitive.test(normalized)||mixed.test(normalized)||
    /@|:\/\/|www\.|\b(?:sk-|gh[pousr]_|github_pat_)|(?:\d[\s().+-]*){7}/.test(normalized))return null;
  if(query.length<3||privateOrInstruction.test(normalized))return null;
  if(command)return query;
  const words=normalized.replace(/^[¿¡]\s*/u,"");
  return question.test(words)&&fresh.test(normalized)&&
    (activities.test(normalized)||publicTopic.test(normalized))?query:null;
}
