import {expect,it} from "vitest";
import {suggestMission,suggestRead} from "../../src/shared/contracts/automatic-tools";
it("selects one read and extracts arguments",()=>{
  expect(suggestRead("Mostre meus e-mails não lidos")).toMatchObject({action:"gmail.list",first:"is:unread"});
  expect(suggestRead("Resuma a planilha ID abc A1:D5")).toEqual({action:"sheets.get",first:"abc",second:"A1:D5"});
  expect(suggestRead("Leia a PR #42 de dono/projeto")).toEqual({action:"github.pull",first:"dono/projeto",second:"42"});
  expect(suggestRead("Minha agenda amanhã",new Date(2026,0,31,15))).toEqual({action:"calendar.list",first:"2026-02-01T00:00",second:"2026-02-02T00:00"});
  expect(suggestRead("Minha agenda e meus e-mails")).toBeUndefined();
  expect(suggestRead("Não acesse o Gmail")).toBeUndefined();
});
it("routes objectives without selecting conflicting effects",()=>{
  expect(suggestMission("Corrija o bug do código")).toBe("runner");
  expect(suggestMission("Gere um PDF")).toBe("artifact");
  expect(suggestMission("Crie uma issue no GitHub")).toBe("github");
  expect(suggestMission("Não execute o runner")).toBeUndefined();
  expect(suggestMission("Crie uma issue e envie um e-mail")).toBeUndefined();
});
