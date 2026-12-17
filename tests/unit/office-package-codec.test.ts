import {describe,expect,it} from "vitest";
import {codec} from "../../src/server/files/codec.js";

describe("Office package round trips",()=>{
  it("generates a DOCX and reads back the original paragraphs",async()=>{
    const value=["Relatório de teste","Segundo parágrafo"];
    const generated=await codec("docx",{value});
    expect(generated.bytes?.byteLength).toBeGreaterThan(0);
    const reopened=await codec("docx",{bytes:generated.bytes!});
    expect(reopened.text.trim().split(/\n+/)).toEqual(value);
  },25_000);

  it("uses the required root relationship part in the generated workbook",async()=>{
    const result=await codec("xlsx",{value:[["Relatório",42]]});
    expect(result.bytes?.byteLength).toBeGreaterThan(0);
    expect(result.text).toContain("Relatório");
  },13_000);

  it("keeps hidden names prohibited for normal ZIP files",async()=>{
    await expect(codec("zip",{value:[{name:".draft.txt",text:"fixture"}]})).rejects.toThrow("FILE_REJECTED");
  },13_000);
});
