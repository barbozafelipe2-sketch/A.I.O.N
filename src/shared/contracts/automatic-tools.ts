import type {Selection} from "./chat-source";

function normalize(text:string){
  return text.slice(0,2048).normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
}
function localTime(day:Date){
  return new Date(day.getTime()-day.getTimezoneOffset()*60000).toISOString().slice(0,16);
}
export function suggestRead(text:string,now=new Date()):Selection|undefined{
  const t=normalize(text);
  if(/\b(nao(?! lidos?\b)|sem consultar|como configurar|como conectar|envie|enviar|crie|criar|agende|adicione|apague|exclua)\b/.test(t))return;
  const matches:Selection[]=[];
  const add=(action:Selection["action"],first="",second="",followUp?:Selection["followUp"])=>matches.push({action,first,second,...(followUp?{followUp}:{})});
  const id=text.match(/\bID\s*[:=]?\s*([a-z0-9_-]+)/i)?.[1];
  const doc=text.match(/docs\.google\.com\/document\/d\/([\w-]+)/i);
  const named=text.match(/["“]([^"”]{1,120})["”]/)?.[1];
  const sheet=text.match(/docs\.google\.com\/spreadsheets\/d\/([\w-]+)/i);
  const range=text.match(/\b(?:[\w.-]+!)?[A-Z]{1,3}\d+:[A-Z]{1,3}\d+\b/i)?.[0];
  if(/\b(gmail|e-?mails?|caixa de entrada)\b/.test(t)) {
    if(id)add("gmail.get",id);
    else add("gmail.list",/\bnao lidos?\b/.test(t)?"is:unread":"");
  }
  if(/\b(agenda|calendario|compromissos|reunioes|google calendar)\b/.test(t)){
    const start=new Date(now.getFullYear(),now.getMonth(),now.getDate()+(/\bamanha\b/.test(t)?1:0));
    const end=new Date(start);
    end.setDate(end.getDate()+1);
    if(/\b(hoje|amanha)\b/.test(t))add("calendar.list",localTime(start),localTime(end));
    else add("calendar.list");
  }
  if(/\b(contatos?|contacts)\b/.test(t)||/people\//.test(t)){
    const person=text.match(/people\/[\w-]+/)?.[0];
    if(person)add("contacts.get",person);else add("contacts.list");
  }
  if(sheet||/\b(planilha|sheets)\b/.test(t))add("sheets.get",sheet?.[1]??id,range);
  else if(doc||/\bgoogle docs?\b/.test(t)){
    if(!doc&&!id&&named)add("drive.list",named,"","docs.get");else add("docs.get",doc?.[1]??id);
  }
  else if(/\bdrive\b/.test(t))add("drive.list",text.match(/["“]([^"”]{1,120})["”]/)?.[1]);
  const repo=text.match(/(?:github\.com\/|(?:^|\s))([\w-]+\/[\w.-]+)/i)?.[1]?.replace(/[.]$/,"");
  if(/\bgithub\b/.test(t)||repo){
    const pull=t.match(/\b(?:pr|pull request|pull)\s*[/#]?\s*(\d+)/);
    if(pull)add("github.pull",repo,pull[1]);
    else if(/\b(checks?|ci)\b/.test(t)){
      const sha=t.match(/\b[a-f0-9]{40}\b/)?.[0];
      if(repo&&!sha)add("github.commits",repo,"","github.checks");else add("github.checks",repo,sha);
    }
    else if(/\bissues?\b/.test(t))add("github.issues",repo);
    else if(/\bcommits?\b/.test(t))add("github.commits",repo);
    else if(/\brepositorios\b/.test(t))add("github.repos");
  }
  return matches.length===1?matches[0]:undefined;
}

const missionPatterns={
  runner:/\b(corrija|corrigir|refatore|refatorar|implemente|revisar|revise)\b.*\b(codigo|bug|repositorio|pull request|testes)\b|\b(use|execute|rode) (o )?runner\b/,
  github:/\b(crie|abra|criar|abrir)\b.*\bissue\b/,
  gmail:/\b(envie|enviar|mande|mandar)\b.*\b(e-?mail|gmail)\b/,
  calendar:/\b(agende|agendar|marque|marcar|crie|criar)\b.*\b(evento|reuniao|compromisso)\b/,
  drive:/\b(crie|salve|criar|salvar)\b.*\bdrive\b/,
  sheets:/\b(adicione|insira|acrescente|inserir|adicionar)\b.*\b(planilha|sheets)\b/,
  docs:/\b(adicione|insira|acrescente|inserir|adicionar)\b.*\bgoogle docs?\b/,
  image:/\b(gere|crie|edite|gerar|criar|editar)\b.*\b(imagem|ilustracao)\b/,
  artifact:/\b(gere|crie|exporte|gerar|criar|exportar)\b.*\b(pdf|docx|pptx|xlsx|zip|csv|json)\b/,
};
export function suggestMission(text:string){
  const t=normalize(text);
  if(/\b(nao|sem executar|apenas explique)\b/.test(t))return;
  const matches=(Object.keys(missionPatterns) as (keyof typeof missionPatterns)[]).filter(key=>missionPatterns[key].test(t));
  return matches.length===1?matches[0]:undefined;
}
