// Local, bounded multilingual recall. No external embedding or model call.
// Terms carry no authority: every result keeps its existing source proof.
const stop=new Set(("what when where about from please remember could would tell summarize have this that were with your how does which "+
  "qual quando onde sobre aquela aquele lembra resume recupera historico conversa falamos para como voce isso esse essa esta este "+
  "quero preciso foi foram feito fazer mais muito agora ainda ja uma umas dos das pelo pela porque entao nosotros esto esta para como "+
  "cuando donde sobre quiero puedo puedes tengo tiene hacer hecho hace por favor").split(" "));
const concepts=[
  "commit commits github repositorio repository branch codigo source code codigo-fonte",
  "deploy deployment publicar publicacao hospedagem hosting producao production",
  "pagamento payment billing cobranca fatura invoice assinatura subscription",
  "senha password credencial credential autenticacao authentication login signin acesso",
  "agenda calendar calendario reuniao meeting compromisso appointment evento event",
  "preco price custo cost orcamento budget tarifa tarif rate valor",
  "arquivo file documento document pdf relatorio report anexo attachment",
  "decisao decision escolha choice preferencia preference combinado agreement",
  "prazo deadline vencimento due entrega delivery",
  "erro error falha failure falhou bug defeito problema issue",
  "memoria memory lembranca recall historico history",
  "pesquisa research busca search procurar lookup investigacao investigation",
  "treino workout exercicio exercise training academia gym",
  "alimentacao nutrition refeicao meal comida food dieta diet",
  "cliente customer usuario user consumidor consumer",
  "trabalho work emprego job carreira career",
  "viagem travel voo flight passagem ticket",
  "casa house imovel property apartamento apartment",
  "seguranca security privacidade privacy protecao protection",
  "notificacao notification aviso alert alerta lembrete reminder"
].map(row=>row.split(" "));
export function foldRecall(value:string){
  return value.normalize("NFD").replace(/\p{M}/gu,"").toLowerCase();
}
export function recallTerms(query:string,expand=true){
  const core=[...new Set(foldRecall(query.slice(0,2000)).match(/[\p{L}\p{N}]{3,40}/gu)??[])]
    .filter(term=>!stop.has(term)).slice(0,12);
  if(!expand)return core;
  const nearby=concepts.filter(group=>group.some(x=>core.includes(x))).flatMap(group=>group);
  return [...new Set([...core,...nearby])].slice(0,28);
}
export function associatedTerm(value:string){
  return /^[\p{L}\p{N}]{4,40}$/u.test(value)&&!stop.has(value);
}
// PostgreSQL built-ins only; trusted column identifiers are selected by callers.
export function foldedSql(column:"cs.content"|"src.content"|"mem.content"|"m.content"|"m.type"|"mem.type"|"source.source_text"|"msg.content_text"){
  return `translate(lower(${column}),'áàâãäéèêëíìîïóòôõöúùûüçñ','aaaaaeeeeiiiiooooouuuucn')`;
}
