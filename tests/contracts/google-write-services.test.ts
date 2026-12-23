import {createHash} from "node:crypto";
import {describe,expect,it} from "vitest";
import {buildSendMessageRequest,sendGmailMessage} from "../../src/server/integrations/workspace/gmail.js";
import {createCalendarEvent} from "../../src/server/integrations/workspace/calendar.js";
import {createGitHubIssue,parseGitHubWriteAllowlist,githubWriteAllowed,GitHubIntegrationError} from "../../src/server/integrations/github/github.js";
import {exactWorkspaceScopes,scopes,workspaceRefreshScope} from "../../src/server/integrations/workspace/oauth.js";
import {verifyImageBytes} from "../../src/server/artifacts/delivery.js";
import type {ArtifactManifestEntry} from "../../src/server/artifacts/manifest.js";

const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v),"utf8").digest("hex");
const transport=(status:number,body:unknown)=>({request:async()=>({status,body})});

describe("Gmail send (AION-004)",()=>{
  it("builds a base64url RFC 822 message with bounded headers",()=>{
    const req=buildSendMessageRequest({to:"a@example.com",subject:"Olá",text:"linha 1\nlinha 2"});
    expect(req).toMatchObject({service:"gmail",method:"POST",path:"gmail/v1/users/me/messages/send"});
    const raw=Buffer.from((req.body as {raw:string}).raw,"base64url").toString("utf8");
    expect(raw).toContain("To: a@example.com");
    expect(raw).toContain("Subject: =?UTF-8?B?");
    expect(raw).toContain("linha 1\r\nlinha 2");
  });
  it("rejects header injection instead of sanitizing it",()=>{
    expect(()=>buildSendMessageRequest({to:"a@example.com",subject:"Hi\r\nBcc: x@y.com",text:"t"})).toThrow();
    expect(()=>buildSendMessageRequest({to:"not-an-email",subject:"Hi",text:"t"})).toThrow();
  });
  it("dispatches and returns a verifiable receipt",async()=>{
    const body={id:"m9",threadId:"t9",labelIds:["SENT"],
      payload:{headers:[{name:"From",value:"me@example.com"},{name:"Subject",value:"Hi"}]}};
    const receipt=await sendGmailMessage(transport(200,body),{to:"a@example.com",subject:"Hi",text:"corpo"});
    expect(receipt).toMatchObject({id:"m9",threadId:"t9",labels:["SENT"],responseHash:hash(body)});
  });
  it("maps provider errors through the shared status mapping",async()=>{
    await expect(sendGmailMessage(transport(403,{}),{to:"a@example.com",subject:"Hi",text:"t"})).rejects.toThrowError("PERMISSION_DENIED");
  });
});

describe("Calendar create dispatch (AION-004)",()=>{
  it("creates an event and returns a verifiable receipt",async()=>{
    const body={id:"e9",status:"confirmed",summary:"Sync",
      start:{dateTime:"2026-01-05T14:00:00Z"},end:{dateTime:"2026-01-05T15:00:00Z"}};
    const receipt=await createCalendarEvent(transport(200,body),
      {summary:"Sync",start:"2026-01-05T14:00:00.000Z",end:"2026-01-05T15:00:00.000Z"});
    expect(receipt).toMatchObject({id:"e9",summary:"Sync",responseHash:hash(body)});
  });
});

describe("GitHub delimited write (AION-004)",()=>{
  it("parses and normalizes the allowlist",()=>{
    expect(parseGitHubWriteAllowlist("Owner/Repo, other/x ,owner/repo")).toEqual(["owner/repo","other/x"]);
    expect(parseGitHubWriteAllowlist(undefined)).toEqual([]);
    expect(()=>parseGitHubWriteAllowlist("not-a-repo")).toThrow();
    expect(githubWriteAllowed(["owner/repo"],"OWNER/REPO")).toBe(true);
    expect(githubWriteAllowed(["owner/repo"],"owner/other")).toBe(false);
  });
  it("refuses a non-allowlisted repo before any network call",async()=>{
    let called=false;
    const t={request:async()=>{called=true;return {status:201,body:{}};}};
    await expect(createGitHubIssue(t,"owner/secret",{title:"x"},["owner/repo"]))
      .rejects.toBeInstanceOf(GitHubIntegrationError);
    expect(called).toBe(false);
  });
  it("creates an issue on an allowlisted repo with a verifiable receipt",async()=>{
    const body={number:11,title:"Bug",state:"open",labels:[{name:"bug"}],created_at:"2026-01-01T00:00:00Z"};
    const receipt=await createGitHubIssue(transport(201,body),"owner/repo",{title:"Bug"},["owner/repo"]);
    expect(receipt).toMatchObject({number:11,title:"Bug",responseHash:hash(body)});
  });
});

describe("OAuth write scopes (AION-004)",()=>{
  it("gmail and calendar grants carry read + write scopes",()=>{
    expect(scopes.gmail).toContain("https://www.googleapis.com/auth/gmail.send");
    expect(scopes.gmail).toContain("https://www.googleapis.com/auth/gmail.readonly");
    expect(scopes.calendar).toContain("https://www.googleapis.com/auth/calendar.events");
    expect(scopes.calendar).toContain("https://www.googleapis.com/auth/calendar.readonly");
    expect(scopes.drive).toBe("https://www.googleapis.com/auth/drive.file");
  });
});

describe("Workspace token refresh and legacy consent",()=>{
  it.each(["gmail","calendar"] as const)("preserves a %s read-only grant without authorizing a write",service=>{
    const full=scopes[service],legacy=full.split(" ")[0]!;
    expect(workspaceRefreshScope(service,["openid",legacy],"read")).toBe(legacy);
    expect(()=>workspaceRefreshScope(service,["openid",legacy],"write")).toThrow("WRONG_SCOPE");
    expect(workspaceRefreshScope(service,full.split(" "),"write")).toBe(full);
    expect(exactWorkspaceScopes(legacy,"openid "+full)).toBe(false);
  });
  it("rejects an unknown scope or malformed stored approval",()=>{
    expect(()=>workspaceRefreshScope("drive",[scopes.drive,"unapproved"],"read")).toThrow("WRONG_SCOPE");
    expect(()=>workspaceRefreshScope("gmail",scopes.gmail,"read")).toThrow("WRONG_SCOPE");
    expect(exactWorkspaceScopes(scopes.drive,"openid "+scopes.drive)).toBe(true);
  });
});

describe("Image artifact verification (AION-006)",()=>{
  const png=new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,1,2,3,4]);
  const entry=(bytes:Uint8Array,kind:ArtifactManifestEntry["kind"]):ArtifactManifestEntry=>({
    id:"00000000-0000-4000-8000-000000000001",taskRef:"00000000-0000-4000-8000-000000000002",
    name:"img.png",kind,mime:kind==="png"?"image/png":"image/jpeg",sizeBytes:bytes.length,
    sha256:createHash("sha256").update(bytes).digest("hex"),
  });
  it("verifies a png entry against its exact bytes",()=>{
    expect(verifyImageBytes(entry(png,"png"),png)).toBe("");
  });
  it("rejects a renamed family and a digest mismatch",()=>{
    expect(()=>verifyImageBytes(entry(png,"jpeg"),png)).toThrowError("INTEGRITY");
    const other=new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,9,9,9,9]);
    expect(()=>verifyImageBytes(entry(png,"png"),other)).toThrowError("INTEGRITY");
  });
});

import {workspaceWriteInput,missionWriteEnabled,extendedMissionWrite} from "../../src/server/integrations/workspace/hosted-write.js";
import {missionTool,needsApproval} from "../../src/server/missions/mission-tool-contract.js";
describe("extended mission write admission",()=>{
  const gmail={action:"gmail.send",message:{to:"a@example.com",subject:"Hi",text:"body"}};
  const calendar={action:"calendar.create",event:{summary:"Sync",start:"2026-12-20T14:00:00.000Z",end:"2026-12-20T15:00:00.000Z"}};
  const github={action:"github.createIssue",repo:"owner/repo",issue:{title:"Bug"}};
  const env={AION_INTEGRATION_WRITES_ENABLED:"1",AION_MISSION_WORKSPACE_ZERO_COST_HOMOLOGATED:"1"};
  it.each([gmail,calendar,github])("requires explicit approval and fails closed outside production",raw=>{
    const input=workspaceWriteInput.parse(raw);
    expect(extendedMissionWrite(input)).toBe(true);
    expect(needsApproval(missionTool.parse({kind:"workspace_write",input}))).toBe(true);
    expect(missionWriteEnabled(input,env)).toBe(false);
  });
  it("requires a separate service switch outside production",()=>{
    expect(missionWriteEnabled(workspaceWriteInput.parse(gmail),{...env,AION_MISSION_GMAIL_WRITE_ENABLED:"1"})).toBe(true);
    expect(missionWriteEnabled(workspaceWriteInput.parse(calendar),{...env,AION_MISSION_GMAIL_WRITE_ENABLED:"1"})).toBe(false);
  });
  it("enables Workspace writes by default in production, while retaining per-lane opt-outs",()=>{
    const prod={APP_ENV:"production"};
    const g=workspaceWriteInput.parse(gmail),c=workspaceWriteInput.parse(calendar),h=workspaceWriteInput.parse(github);
    expect(missionWriteEnabled(g,prod)).toBe(true);
    expect(missionWriteEnabled(c,prod)).toBe(true);
    expect(missionWriteEnabled(h,prod)).toBe(false);
    for(const key of ["AION_INTEGRATION_WRITES_ENABLED","AION_MISSION_WORKSPACE_ZERO_COST_HOMOLOGATED"]){
      expect(missionWriteEnabled(g,{...prod,[key]:"0"})).toBe(false);
      expect(missionWriteEnabled(c,{...prod,[key]:"0"})).toBe(false);
    }
    expect(missionWriteEnabled(g,{...prod,AION_MISSION_GMAIL_WRITE_ENABLED:"0"})).toBe(false);
    expect(missionWriteEnabled(c,{...prod,AION_MISSION_CALENDAR_WRITE_ENABLED:"invalid"})).toBe(false);
  });
  it("rejects invalid recipient, calendar invitees and repository traversal",()=>{
    expect(workspaceWriteInput.safeParse({...gmail,message:{...gmail.message,to:"bad"}}).success).toBe(false);
    expect(workspaceWriteInput.safeParse({...calendar,event:{...calendar.event,attendees:["a@example.com"]}}).success).toBe(false);
    expect(workspaceWriteInput.safeParse({...github,repo:"owner/.."}).success).toBe(false);
  });
});
