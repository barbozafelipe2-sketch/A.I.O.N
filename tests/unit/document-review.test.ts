import {readFileSync} from "node:fs";
import {describe,expect,it} from "vitest";
import {documentSections,documentOutputBytes,previewKind} from "../../src/shared/contracts/document-preview.js";
import {maxChatReferenceBytes} from "../../src/shared/contracts/chat-text-sources.js";
import {listSchema} from "../../src/shared/contracts/mission-catalog.js";
import {netlifyRunnerCapability,netlifyRunnerUnavailable} from "../../src/server/coding/netlify-runner.js";
import {codec} from "../../src/server/files/codec.js";

describe("reviewed private document sources",()=>{
  it("packages the isolated readers with the uploads function",()=>{
    const config=readFileSync("netlify.toml","utf8").split('[functions."uploads"]')[1]?.split("[functions.")[0]??"";
    for(const dep of ["mammoth","pdfjs-dist","saxes","yauzl","src/server/files/*.mjs"])
      expect(config).toContain('"'+dep+'"');
  });
  it.each(["a","é","水","🦉","\r\n"])("preserves complete text at UTF-8 boundaries %s",suffix=>{
    const input="x".repeat(maxChatReferenceBytes-1)+suffix.repeat(13000);
    const parts=documentSections(input);
    expect(parts.join("")).toBe(input);
    expect(parts.every(s=>Buffer.byteLength(s)<=maxChatReferenceBytes&&Buffer.from(s).toString()===s)).toBe(true);
  });
  it("rejects invalid output without truncating",()=>{
    for(const invalid of [" ","a"+String.fromCharCode(0),"x".repeat(documentOutputBytes+1)])
      expect(()=>documentSections(invalid)).toThrow();
    expect(previewKind("application/zip")).toBeNull();
    expect(previewKind("image/png")).toBeNull();
  });
  it("rejects malformed inputs and format mismatches",async()=>{
    await expect(codec("pdf",{bytes:Buffer.from("invalid")})).rejects.toThrow();
    const file=await codec("docx",{value:["Check123"]});
    await expect(codec("pptx",{bytes:file.bytes!})).rejects.toThrow();
  },30000);
  it.each(["application/pdf","application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation"])("reads %s in the isolated worker",async mime=>{
    const kind=previewKind(mime)!;
    const value=kind==="xlsx"?[["Check123"]]:["Check123"];
    const file=await codec(kind,{value});
    const parsed=await codec(kind,{bytes:file.bytes!});
    expect(documentSections(parsed.text).join("")).toContain("Check123");
  },30000);
});

describe("cognitive mission catalogue",()=>{
  const payload={items:[],recentReauth:false,canQueue:true,tools:{docs:false,artifact:true,image:{slot:"test",ceiling:5}}};
  it.each([netlifyRunnerUnavailable,"RUNNER_PROVIDER_CAP_UNAVAILABLE"])("keeps other tools available when %s",reason=>{
    const result=listSchema.parse({...payload,runner:{...netlifyRunnerCapability,reason}});
    expect(result.tools.image?.ceiling).toBe(5);
    expect(result.runner?.state).toBe("BLOCKED");
    expect(result.runnerInApp).toBeUndefined();
  });
  it("does not accept an invented capability",()=>{
    expect(listSchema.safeParse({...payload,runner:{...netlifyRunnerCapability,reason:"READY"}}).success).toBe(false);
  });
});
