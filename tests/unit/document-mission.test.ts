import {it,expect} from "vitest";
import {requestsDocument} from "../../src/server/chat/document-mission.js";

it.each(["Então quero um PDF com pesquisa e revisão sobre Miami","Em PDF por favor","Faça um dossiê completo sobre isso","Generate a detailed report"])("routes %s",text=>expect(requestsDocument(text)).toBe(true));
it.each(["O que é PDF?","Não gere PDF","Quero resumir o PDF","Como criar um PDF?","Faça um relatório detalhado em Word","Tem algo em Miami?"])("keeps %s in chat",text=>expect(requestsDocument(text)).toBe(false));
