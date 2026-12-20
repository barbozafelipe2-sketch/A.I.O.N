import {describe, expect, it, vi} from "vitest";
import {commitApprovedMain, describeMainCommit, reconcileMainCommit} from "../../src/server/integrations/github/direct-main-commit.js";
const expectedHead="a".repeat(40), sha="b".repeat(40);
const repository="owner/aion";
const scope={repository,allowedFiles:new Set(["src/tool.ts","docs/readme.md"])};
const req={operation:"11111111-1111-4111-8111-111111111111",repository,expectedHead,message:"Apply reviewed change",
  edits:[{path:"src/tool.ts",text:"export const valid = true;\n"}]};
const token="fake-test-github-token";
const proof=(parent=expectedHead)=>Response.json({data:{createCommitOnBranch:{commit:{oid:sha,parents:{nodes:[{oid:parent}]}}}}});
describe("GitHub App direct commit on main",()=>{
  it("commits directly via head compare-and-swap, without a new branch or PR",async()=>{
    const order:string[]=[];
    const request=vi.fn(async (url, init)=>{
      order.push("POST");
      const body=JSON.parse(String(init?.body));
      expect(url).toBe("https://api.github.com/graphql");
      expect(init?.redirect).toBe("error");
      expect(body.variables.input).toMatchObject({branch:{repositoryNameWithOwner:repository,refName:"refs/heads/main"},
        expectedHeadOid:expectedHead,message:{headline:req.message,body:"AION-Operation: "+req.operation},fileChanges:{additions:[{path:req.edits[0]!.path,contents:Buffer.from(req.edits[0]!.text).toString("base64")}]}});
      return proof();
    });
    const out=await commitApprovedMain(req,scope,{token,request,consumeApproval:async binding=>{
      order.push("approval"); expect(binding).toEqual(describeMainCommit(req,scope)); return true;
    }});
    expect(out).toMatchObject({state:"COMMITTED",sha});
    expect(order).toEqual(["approval","POST"]);
  });
  it("rejects scope changes, duplicate paths and modified text that no longer matches approval",async()=>{
    const request=vi.fn(async()=>proof());
    const reviewed=describeMainCommit(req,scope)!;
    const deps={token,request,consumeApproval:async (b:typeof reviewed)=>b.intentHash===reviewed.intentHash};
    for(const draft of [{...req,repository:"other/aion"},{...req,edits:[{path:"../tool.ts",text:"x"}]},
      {...req,edits:[...req.edits,...req.edits]},{...req,edits:[{...req.edits[0]!,text:"changed after review"}]},
      {...req,expectedHead:"d".repeat(40)}]){
      expect(await commitApprovedMain(draft,scope,deps)).toMatchObject({state:"NOT_DISPATCHED"});
    }
    expect(request).not.toHaveBeenCalled();
  });
  it("treats branch rules and missing or mismatched proof as uncertain, without a write retry",async()=>{
    for(const response of [Response.json({errors:[{message:"head moved or protected"}]}),proof("c".repeat(40))]){
      let consumed=false;
      const request=vi.fn(async()=>response);
      const deps={token,request,consumeApproval:async()=>consumed?false:(consumed=true)};
      expect(await commitApprovedMain(req,scope,deps)).toMatchObject({state:"UNCERTAIN"});
      expect(await commitApprovedMain(req,scope,deps)).toMatchObject({state:"NOT_DISPATCHED"});
      expect(request).toHaveBeenCalledTimes(1);
    }
  });
});

describe("GitHub main commit recovery",()=>{
  const match={sha,parents:[{sha:expectedHead}],commit:{message:req.message+"\n\nAION-Operation: "+req.operation+"\n"}};
  const file={filename:req.edits[0]!.path,status:"modified"};
  it("recovers an accepted write after losing the response, without making a second write",async()=>{
    let commitMessage="";
    const write=vi.fn(async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1])=>{
      const {message}=JSON.parse(String(init?.body)).variables.input;
      commitMessage=message.headline+"\n\n"+message.body;
      throw Error("Network cut after GitHub accepted the change");
    });
    const out=await commitApprovedMain(req,scope,{token,request:write,consumeApproval:async()=>true});
    expect(out).toMatchObject({state:"UNCERTAIN"});
    const recentMain=vi.fn(async()=>[
      {sha:"c".repeat(40),parents:[{sha}],commit:{message:"A subsequent push"}},
      {...match,commit:{message:commitMessage}},
    ]);
    const changedFiles=vi.fn(async()=>[file]);
    const readText=vi.fn(async()=>req.edits[0]!.text);
    expect(await reconcileMainCommit(req,scope,{recentMain,changedFiles,readText})).toBe(sha);
    expect(changedFiles).toHaveBeenCalledWith(sha);
    expect(readText).toHaveBeenCalledWith(sha,file.filename);
    expect(write).toHaveBeenCalledTimes(1);
  });
  it("keeps uncertain results uncertain without the exact parent, marker, change set and bytes",async()=>{
    for(const commits of [[],[{...match,parents:[{sha:"d".repeat(40)}]}],
      [{...match,commit:{message:req.message}}],[match,{...match,sha:"c".repeat(40)}]]){
      const changedFiles=vi.fn(async()=>[file]);
      expect(await reconcileMainCommit(req,scope,{recentMain:async()=>commits,changedFiles,readText:async()=>req.edits[0]!.text})).toBeNull();
      expect(changedFiles).not.toHaveBeenCalled();
    }
    expect(await reconcileMainCommit(req,scope,{recentMain:async()=>[match],
      changedFiles:async()=>[file,{filename:"unexpected.ts",status:"added"}],readText:async()=>req.edits[0]!.text})).toBeNull();
    expect(await reconcileMainCommit(req,scope,{recentMain:async()=>[match],
      changedFiles:async()=>[file],readText:async()=>"different bytes"})).toBeNull();
  });
});
