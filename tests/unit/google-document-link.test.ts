import {describe,expect,it} from "vitest";
import {googleDocumentFromMessage} from "../../src/shared/contracts/google-document-link.js";
describe("server-side exact Google document source",()=>{
  it("pins a single document without forwarding URL parameters",()=>{
    expect(googleDocumentFromMessage("O que diz https://docs.google.com/document/d/abc_123/edit?usp=sharing")).toBe("abc_123");
    expect(googleDocumentFromMessage("https://docs.google.com/document/d/abc_123/view")).toBe("abc_123");
  });
  it.each(["https://docs.google.com/spreadsheets/d/abc/edit","https://docs.google.com.evil.test/document/d/abc/edit","https://docs.google.com/document/d/abc/edit?token=secret","https://docs.google.com/document/d/abc/edit#heading","> https://docs.google.com/document/d/abc/edit","https://docs.google.com/document/d/abc/edit https://docs.google.com/document/d/other/edit"])("rejects unsupported or ambiguous source %s",x=>expect(googleDocumentFromMessage(x)).toBeNull());
});
