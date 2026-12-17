import { describe, expect, it } from "vitest";
import { chatStopCommand, latestChatRequest, mobileChatStatus, specificChatStopSeq } from "../../src/features/chat/message-presentation.js";

describe("mobile chat status",()=>{
  it("does not mistake queued or recovery work for a live provider response",()=>{
    expect(mobileChatStatus("QUEUED",false)).toBe("Aguardando resposta");
    expect(mobileChatStatus("RECONCILING",false)).toBe("Verificando resposta");
    expect(mobileChatStatus("RUNNING",false)).toBe("Respondendo");
    expect(mobileChatStatus("STREAMING",false)).toBe("Respondendo");
  });
  it("keeps incomplete, unavailable and interrupted outcomes distinct",()=>{
    expect(mobileChatStatus("PARTIAL",false)).toBe("Resposta incompleta");
    expect(mobileChatStatus("PARTIAL",false,"CHAT_RESPONSE_UNAVAILABLE")).toBe("Resposta indisponível");
    expect(mobileChatStatus("RUNNING",true)).toBe("Parando…");
    expect(mobileChatStatus("CANCELLED",true)).toBe("Interrompida");
    expect(mobileChatStatus("COMPLETED",false)).toBeNull();
  });
});
describe("stop command",()=>{
  it.each(["para"," PARE! ","Parar.","para?"])("recognizes the standalone command %s",text=>{
    expect(chatStopCommand(text)).toBe("LATEST");
  });
  it.each(["para mim", "pode parar", "para!!!", "olá", ""])("leaves normal text untouched: %s",text=>{
    expect(chatStopCommand(text)).toBeNull();
  });
});

it("offers explicit choice instead of inventing which earlier request to stop",()=>{
  expect(chatStopCommand("pare o pedido 2")).toBe("CHOOSE");
  expect(chatStopCommand("cancele a mensagem sobre Recife")).toBe("CHOOSE");
  expect(chatStopCommand("para a escola eu uso ônibus")).toBeNull();
  expect(chatStopCommand("para a mensagem abaixo, corrija o texto")).toBeNull();
  expect(chatStopCommand("para o pedido 2")).toBe("CHOOSE");
});
it("selects only the newest request regardless of its state, not the last task to start",()=>{
  const latest={seq:4,role:"USER",status:"COMPLETED"};
  expect(latestChatRequest([{seq:1,role:"USER",status:"RUNNING"},latest,{seq:5,role:"ASSISTANT",status:"STREAMING"}])).toBe(latest);
  expect(latestChatRequest([{seq:3,role:"USER",status:"QUEUED"},{seq:1,role:"USER",status:"RUNNING"}])?.seq).toBe(3);
});

it("recognizes a natural request to stop a specific job",()=>{
  expect(chatStopCommand("Para de fazer a auditoria")).toBe("CHOOSE");
  expect(chatStopCommand("Para responder melhor, leia o contexto")).toBeNull();
});

it("matches an explicit request number without guessing a textual target",()=>{
  expect(specificChatStopSeq("Para o pedido #42.")).toBe(42);
  expect(specificChatStopSeq("para de responder sobre a página 42")).toBeNull();
});
