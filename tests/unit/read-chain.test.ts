import {describe,expect,it} from "vitest";
import {suggestRead} from "../../src/shared/contracts/automatic-tools.js";
import {chainCredentialScope,resolveReadFollowUp,boundedChainResult} from "../../src/server/integrations/read-chain.js";
import {integrationReadInput} from "../../src/server/integrations/hosted-read.js";
import {approvedReadChain,externalReadConsent} from "../../src/server/queue/approved-external-read.js";
const drive=integrationReadInput.parse({action:"drive.list",name:"Contract"});
const commits=integrationReadInput.parse({action:"github.commits",repo:"owner/repo"});
const file={id:"verified-id",name:"Contract",mimeType:"application/vnd.google-apps.document"};
const sha="a".repeat(40);
describe("authorized read chains",()=>{
  it("derives a single exact Drive/Docs result, rejecting incomplete, ambiguous or wrong-type lists",()=>{
    expect(resolveReadFollowUp(drive,"docs.get",{files:[file]})).toEqual({action:"docs.get",fileId:file.id});
    for(const result of [{files:[file,file]},{files:[{...file,name:"Contract Copy"}]},{files:[{...file,mimeType:"application/pdf"}]},{files:[file],nextPageToken:"more"},{files:[file],incompleteSearch:true},{files:[{...file,id:"../escape"}]}])
      expect(resolveReadFollowUp(drive,"docs.get",result)).toBeNull();
    expect(chainCredentialScope({action:"drive.list"},"docs.get")).toBeNull();
  });
  it("checks only the first commit returned for the exact approved repo and page",()=>{
    expect(resolveReadFollowUp(commits,"github.checks",[{sha},{sha:"b".repeat(40)}])).toEqual({action:"github.checks",repo:"owner/repo",sha});
    expect(resolveReadFollowUp(commits,"github.checks",[{sha:"unsafe"}])).toBeNull();
    expect(resolveReadFollowUp(commits,"docs.get",[{sha}])).toBeNull();
    expect(chainCredentialScope({action:"github.commits",repo:"owner/repo",page:2},"github.checks")).toBeNull();
  });
  it("suggests a named document and latest commit checks without inventing resource IDs",()=>{
    expect(suggestRead('Leia Google Docs "Contract"')).toEqual({action:"drive.list",first:"Contract",second:"",followUp:"docs.get"});
    expect(suggestRead("Confira CI do GitHub owner/repo")).toEqual({action:"github.commits",first:"owner/repo",second:"",followUp:"github.checks"});
  });
  it("retains explicit consent and rejects arbitrary second actions",()=>{
    const input=externalReadConsent.parse({input:{action:"drive.list",name:"Contract"},allowModelAccess:true,followUp:"docs.get"});
    expect(approvedReadChain(input)).toBe(true);
    expect(approvedReadChain({...input,followUp:"github.checks"})).toBe(false);
    expect(externalReadConsent.safeParse({...input,followUp:"gmail.send"}).success).toBe(false);
  });
  it("bounds a long document excerpt, marks partial content, and rejects target mismatch",()=>{
    const input={action:"docs.get" as const,fileId:"verified-id"};
    const raw={id:"verified-id",title:"Contract",text:"é".repeat(5000),truncated:false};
    expect(boundedChainResult(input,raw)).toMatchObject({id:"verified-id",truncated:true});
    const result=boundedChainResult(input,raw);
    expect(JSON.stringify(result).length).toBeLessThan(5000);
    expect(()=>boundedChainResult(input,{...raw,id:"wrong"})).toThrow();
  });
});
