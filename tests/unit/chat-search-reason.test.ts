import {describe,expect,it} from "vitest";
import {searchStatus} from "../../src/server/chat/history.js";
import {publicChatTaskReason} from "../../src/server/chat/public-task-reason.js";
import {chatTaskReasonText} from "../../src/features/chat/message-presentation.js";

describe("public failure projections",()=>{
  const receipt=(status:string)=>JSON.stringify({text:JSON.stringify({result:{status,error:"private provider detail"}})});
  it.each([
    ["NO_RESULTS","Nenhuma fonte confirmou"],
    ["NOT_PUBLIC_QUERY","Busca não iniciada: envie só a parte pública da consulta."],
    ["INSUFFICIENT_BUDGET","Busca não iniciada: orçamento indisponível."],
    ["SEARCH_TIMEOUT","A busca demorou demais e não retornou fontes confirmadas."],
    ["SEARCH_OUTCOME_UNCERTAIN","Não foi possível confirmar o resultado da busca."],
    ["CONSENT_INVALID","Busca não autorizada nesta mensagem."],
    ["private provider detail","Busca indisponível"],
  ])("translates only fixed receipt codes: %s",(code,line)=>{
    expect(searchStatus("CONFIRMED",receipt(code),"COMPLETED")).toBe(line);
    expect(searchStatus("PENDING",receipt(code),"RUNNING")).toBe("Pesquisando…");
  });
  it("keeps actionable terminal reasons without reflecting provider text",()=>{
    const code="CHAT_PROVIDER_TOOL_INVALID";
    expect(publicChatTaskReason(code)).toBe(code);
    expect(chatTaskReasonText("PARTIAL",code)).toBe("O modelo não conseguiu pedir a ferramenta corretamente.");
    expect(chatTaskReasonText("RUNNING",code)).toBeNull();
    expect(chatTaskReasonText("BLOCKED","private provider detail")).toBeNull();
    expect(publicChatTaskReason("private provider detail")).toBeNull();
  });
});
