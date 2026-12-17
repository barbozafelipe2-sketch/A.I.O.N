import {describe,expect,it} from "vitest";
import {publicSearchIntent} from "../../src/features/chat/public-search-intent.js";

describe("public information in the main composer",()=>{
  it.each([
    "O que tem pra fazer hoje em Miami?",
    "Quais shows são hoje em Miami?",
    "Where are the events tonight in Miami today?",
    "¿Qué está pasando hoy en Miami?".replace("¿",""),
    "Qual a previsão do tempo amanhã em Miami?",
  ])("routes a current, public request: %s",query=>expect(publicSearchIntent(query)).toBe(query));

  it("supports an explicit web prefix without forwarding it",()=>{
    expect(publicSearchIntent("/web história da Little Havana")).toBe("história da Little Havana");
    expect(publicSearchIntent("Pesquisa na internet: museus de Miami")).toBe("museus de Miami");
  });

  it.each(["Oi","Para","Me lembre dos eventos hoje","Qual é o meu e-mail hoje?",
    "Quais são os eventos dos meus clientes hoje?", "Onde acho meus arquivos hoje?",
    "/web use meu password para pesquisar","/web https://example.test/private","/web Miami\nsegue minha senha",
    "O que é Miami?"])("does not externally route %s",query=>expect(publicSearchIntent(query)).toBeNull());
});
