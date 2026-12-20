import {z} from "zod";

export const sources={
  "gmail.list":["Gmail · listar mensagens","Filtro do Gmail (opcional)"],
  "gmail.get":["Gmail · abrir mensagem","ID da mensagem"],
  "calendar.list":["Agenda · listar eventos","Início local","Fim local"],
  "contacts.list":["Contatos · listar"],
  "contacts.get":["Contatos · consultar","Identificador people/…"],
  "drive.list":["Drive · listar arquivos","Nome do arquivo (opcional)"],
  "docs.get":["Docs · ler documento","ID do documento"],
  "sheets.get":["Sheets · ler intervalo","ID da planilha","Intervalo, por exemplo Página1!A1:D10"],
  "github.repos":["GitHub · listar repositórios"],
  "github.issues":["GitHub · listar issues","Dono/repositório"],
  "github.pull":["GitHub · ler pull request","Dono/repositório","Número da PR"],
  "github.commits":["GitHub · listar commits","Dono/repositório"],
  "github.checks":["GitHub · verificar commit","Dono/repositório","SHA completo do commit"],
};
export const readSelection=z.object({action:z.enum(Object.keys(sources) as [keyof typeof sources,...(keyof typeof sources)[]]),first:z.string().max(256),second:z.string().max(200),followUp:z.enum(["docs.get","github.checks"]).optional()}).strict();
export type Selection=z.infer<typeof readSelection>;
export function readInput({action,first,second}:Selection){
  switch(action){
    case "gmail.list":return {action,query:first||undefined,maxResults:10};
    case "gmail.get":return {action,messageId:first};
    case "calendar.list":{
      const start=Date.parse(first),end=Date.parse(second);
      if(!(end>start&&end-start<=366*86400000))throw Error("INVALID_WINDOW");
      return {action,timeMin:new Date(start).toISOString(),timeMax:new Date(end).toISOString()};
    }
    case "contacts.get":return {action,resourceName:first};
    case "drive.list":return {action,name:first||undefined};
    case "docs.get":return {action,fileId:first};
    case "sheets.get":return {action,fileId:first,range:second};
    case "github.pull":return {action,repo:first,number:Number(second)};
    case "github.checks":return {action,repo:first,sha:second};
    case "github.commits":case "github.issues":return {action,repo:first};
    default:return {action};
  }
}
