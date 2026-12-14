import {describe,expect,it} from "vitest";
import {listGmailMessages,getGmailMessage,projectGmailMessage} from "../../src/server/integrations/workspace/gmail.js";
import {listCalendarEvents,buildCreateEventRequest,projectCalendarEvent} from "../../src/server/integrations/workspace/calendar.js";
import {listContacts,projectPerson} from "../../src/server/integrations/workspace/contacts.js";
import {listGitHubIssues,getGitHubPull,buildCreateIssueRequest} from "../../src/server/integrations/github/github.js";
import {exportKeyFor,planExportRecovery} from "../../src/server/integrations/workspace/export-recovery.js";
import {GoogleApiError} from "../../src/server/integrations/workspace/google-api.js";
import {GitHubIntegrationError} from "../../src/server/integrations/github/github.js";

const transport=(status:number,body:unknown)=>({request:async()=>({status,body})});

describe("Gmail (F05)",()=>{
  it("projects headers, allowlisted labels and a bounded snippet only",async()=>{
    const message=await getGmailMessage(transport(200,{
      id:"m1",threadId:"t1",labelIds:["INBOX","UNREAD","Label_42"],snippet:"hello",
      internalDate:"1767225600000",
      payload:{headers:[{name:"From",value:"a@example.com"},{name:"Subject",value:"Hi"}]},
    }),"m1");
    expect(message).toEqual({id:"m1",threadId:"t1",labels:["INBOX","UNREAD"],from:"a@example.com",
      subject:"Hi",receivedAt:"2026-01-01T00:00:00.000Z",snippet:"hello"});
  });
  it("maps 403 to PERMISSION_DENIED",async()=>{
    await expect(listGmailMessages(transport(403,{}))).rejects.toBeInstanceOf(GoogleApiError);
  });
  it("projects a list page",async()=>{
    const page=await listGmailMessages(transport(200,{messages:[{id:"m1",threadId:"t1"}],nextPageToken:"n"}));
    expect(page).toEqual({messages:[{id:"m1",threadId:"t1"}],nextPageToken:"n"});
    expect(projectGmailMessage({id:"m2",threadId:"t2"}).labels).toEqual([]);
  });
});

describe("Calendar (F05)",()=>{
  it("projects events with attendee counts, not addresses",async()=>{
    const event=projectCalendarEvent({id:"e1",status:"confirmed",summary:"Sync",
      start:{dateTime:"2026-01-05T14:00:00Z"},end:{dateTime:"2026-01-05T15:00:00Z"},
      attendees:[{email:"a@x.com"},{email:"b@x.com"}],organizer:{self:true}});
    expect(event).toEqual({id:"e1",status:"confirmed",summary:"Sync",start:"2026-01-05T14:00:00.000Z",
      end:"2026-01-05T15:00:00.000Z",allDay:false,attendeeCount:2,organizerSelf:true});
  });
  it("lists events through the transport",async()=>{
    const page=await listCalendarEvents(transport(200,{items:[]}),
      {timeMin:"2026-01-01T00:00:00.000Z",timeMax:"2026-02-01T00:00:00.000Z"});
    expect(page).toEqual({events:[],nextPageToken:null});
  });
  it("builds a create-event request and rejects inverted windows",()=>{
    const req=buildCreateEventRequest({summary:"Plan",start:"2026-01-05T14:00:00.000Z",end:"2026-01-05T15:00:00.000Z"});
    expect(req.method).toBe("POST");
    expect(()=>buildCreateEventRequest({summary:"X",start:"2026-01-05T15:00:00.000Z",end:"2026-01-05T14:00:00.000Z"}))
      .toThrowError("INVALID_EVENT_WINDOW");
  });
});

describe("Contacts (F05)",()=>{
  it("projects a person with deduped emails and phones",()=>{
    expect(projectPerson({resourceName:"people/1",names:[{displayName:"Ana"}],
      emailAddresses:[{value:"a@x.com"},{value:"a@x.com"}],phoneNumbers:[{value:"+1 555"}]}))
      .toEqual({resourceName:"people/1",displayName:"Ana",emails:["a@x.com"],phones:["+1 555"]});
  });
  it("lists connections",async()=>{
    const page=await listContacts(transport(200,{connections:[{resourceName:"people/1"}]}));
    expect(page.contacts).toHaveLength(1);
  });
});

describe("GitHub (F05)",()=>{
  it("projects issues and flags pull requests",async()=>{
    const issues=await listGitHubIssues(transport(200,[
      {number:7,title:"Bug",state:"open",labels:[{name:"bug"}],created_at:"2026-01-01T00:00:00Z"},
      {number:8,title:"PR",state:"open",created_at:"2026-01-01T00:00:00Z",pull_request:{url:"x"}},
    ]),"owner/repo");
    expect(issues[0]).toMatchObject({number:7,labels:["bug"],isPullRequest:false});
    expect(issues[1]?.isPullRequest).toBe(true);
  });
  it("projects a pull request and maps 404",async()=>{
    const pull=await getGitHubPull(transport(200,{number:3,title:"Feat",state:"closed",merged:true,
      head:{ref:"feat"},base:{ref:"main"},created_at:"2026-01-01T00:00:00Z"}),"owner/repo",3);
    expect(pull).toMatchObject({merged:true,headRef:"feat",baseRef:"main"});
    await expect(getGitHubPull(transport(404,{}),"owner/repo",3)).rejects.toBeInstanceOf(GitHubIntegrationError);
  });
  it("builds a create-issue request",()=>{
    expect(buildCreateIssueRequest("owner/repo",{title:"Hello"})).toMatchObject({method:"POST",
      path:"repos/owner/repo/issues"});
  });
});

describe("Workspace export recovery (F05)",()=>{
  const identity={ownerId:"00000000-0000-4000-8000-000000000001",sourceRef:"chat:1",
    destination:"DRIVE" as const,format:"pdf",payloadHash:"a".repeat(64)};
  const now="2026-02-01T00:00:00.000Z";
  it("derives a stable key and plans CREATE when no record exists",()=>{
    expect(exportKeyFor(identity)).toBe(exportKeyFor({...identity}));
    expect(planExportRecovery(identity,null,now)).toEqual({action:"CREATE"});
  });
  it("reuses a confirmed export instead of creating a copy",()=>{
    const key=exportKeyFor(identity);
    expect(planExportRecovery(identity,{key,status:"CONFIRMED",destinationRef:"drive:file1",
      leaseUntil:null,payloadHash:identity.payloadHash},now)).toEqual({action:"REUSE",destinationRef:"drive:file1"});
  });
  it("holds UNCERTAIN and live-lease attempts; resumes expired ones",()=>{
    const key=exportKeyFor(identity);
    const base={key,destinationRef:null,payloadHash:identity.payloadHash};
    expect(planExportRecovery(identity,{...base,status:"UNCERTAIN",leaseUntil:null},now))
      .toEqual({action:"HELD",reason:"UNCERTAIN"});
    expect(planExportRecovery(identity,{...base,status:"PENDING",leaseUntil:"2026-02-02T00:00:00.000Z"},now))
      .toEqual({action:"HELD",reason:"LEASE_ACTIVE"});
    expect(planExportRecovery(identity,{...base,status:"PENDING",leaseUntil:"2026-01-01T00:00:00.000Z"},now))
      .toEqual({action:"RESUME",key});
  });
});
