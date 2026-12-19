import {describe,expect,it,vi} from "vitest";
import {readInput,readSelection} from "../../src/shared/contracts/chat-source";
import {externalReadConsent} from "../../src/server/queue/approved-external-read";
import {settings} from "../../src/server/integrations/workspace/oauth";
import {missionTool} from "../../src/server/queue/tool-registry";

describe("chat source contracts",()=>{
  const samples:Record<string,string[]>={
    "gmail.list":["in:inbox"],"gmail.get":["message_id"],
    "calendar.list":["2026-05-01T00:00:00.000Z","2026-05-02T00:00:00.000Z"],
    "contacts.get":["people/person1"],"contacts.list":[],"drive.list":["demo"],
    "docs.get":["document"],"sheets.get":["sheet","A1:B2"],
    "github.repos":[],"github.issues":["owner/demo"],"github.pull":["owner/demo","2"],
    "github.commits":["owner/demo"],"github.checks":["owner/demo","a".repeat(40)],
  };
  it.each(readSelection.shape.action.options)("admits %s only with model consent",action=>{
    const [first="",second=""]=samples[action]!;
    const input=readInput({action,first,second});
    const payload={input,dispatchMode:"BEFORE_BRAIN",allowModelAccess:true};
    expect(externalReadConsent.parse(payload).input.action).toBe(action);
    expect(externalReadConsent.safeParse({...payload,allowModelAccess:false}).success).toBe(false);
  });
  it("rejects inverted calendar windows",()=>{
    expect(()=>readInput({action:"calendar.list",first:"2026-04-02",second:"2026-04-01"})).toThrow();
  });
  it("admits Drive and Sheets through the mission schema",()=>{
    for(const input of [{action:"drive.createText",folderId:"folder",name:"demo",text:"abc"},
      {action:"sheets.appendRows",fileId:"sheet",range:"A1:B2",values:[["one","two"]]}]){
      expect(missionTool.parse({kind:"workspace_write",input}).kind).toBe("workspace_write");
    }
  });
  it("accepts both supported Google flags and fails closed for other values",()=>{
    try{
      vi.stubEnv("AION_DOCS_CLIENT_ID","fixture").stubEnv("AION_DOCS_CLIENT_SECRET","fixture").stubEnv("OAUTH_ACTIVE_VERSION","v");
      for(const flag of ["true","1","false","0","yes"]){
        vi.stubEnv("AION_DOCS_ENABLED",flag);
        expect(Boolean(settings("docs","https://example.test",JSON.stringify({v:Buffer.alloc(32).toString("base64")})))).toBe(["true","1"].includes(flag));
      }
    }finally{vi.unstubAllEnvs();}
  });
});
