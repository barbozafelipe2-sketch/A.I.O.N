import {createHash} from "node:crypto";
import {afterEach,describe,expect,it,vi} from "vitest";
import {investigateGitHub,githubInvestigationArgs} from "../../src/server/integrations/github/investigation-tools.js";

const repo="example/project",commit="a".repeat(40),treeSha="b".repeat(40);
const blob=(s:string)=>{
  const data=Buffer.from(s);
  return {sha:createHash("sha1").update("blob "+data.length+"\0").update(data).digest("hex"),size:data.length,
    encoding:"base64",content:data.toString("base64")};
};
const alpha=blob("first\nNEEDLE present\nlast"),beta=blob("nothing\nneedle SECOND");
const fixture=[
  {path:"src/a.ts",type:"blob",mode:"100644",sha:alpha.sha,size:alpha.size},
  {path:"src/b.ts",type:"blob",mode:"100644",sha:beta.sha,size:beta.size},
  {path:"src/link.ts",type:"blob",mode:"120000",sha:alpha.sha,size:alpha.size},
  {path:".env",type:"blob",mode:"100644",sha:alpha.sha,size:alpha.size},
  {path:"src/credentials.json",type:"blob",mode:"100644",sha:beta.sha,size:beta.size},
  {path:"vendor/dependency.ts",type:"blob",mode:"100644",sha:alpha.sha,size:alpha.size},
];
function setup(truncated=false){
  const requests:string[]=[];
  const mock=vi.fn(async (input:URL,init?:RequestInit)=>{
    expect(input.origin).toBe("https://api.github.com");
    expect(init?.redirect).toBe("error");expect(init?.credentials).toBe("omit");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer linked-token");
    requests.push(input.pathname);
    const root="/repos/"+repo;
    if(input.pathname===root+"/commits/"+commit)return Response.json({sha:commit,commit:{tree:{sha:treeSha}}});
    if(input.pathname===root+"/git/trees/"+treeSha)return Response.json({tree:fixture,truncated});
    if(input.pathname===root+"/git/blobs/"+alpha.sha)return Response.json(alpha);
    if(input.pathname===root+"/git/blobs/"+beta.sha)return Response.json(beta);
    if(input.pathname===root)return Response.json({full_name:repo,default_branch:"main",private:true});
    return new Response("",{status:404});
  });
  vi.stubGlobal("fetch",mock);
  const auth={access:vi.fn(async()=> "linked-token"),ensureAuthorized:vi.fn(async()=>true)};
  return {auth,requests,mock};
}
afterEach(()=>vi.unstubAllGlobals());

describe("pinned GitHub investigation",()=>{
  it("uses only pages of the immutable tree, excluding paths with secrets, links and generated trees",async()=>{
    const {auth,requests}=setup(true);
    const first=await investigateGitHub({repo,commit},{action:"tree",limit:1},auth);
    expect(first).toMatchObject({status:"OK",repo,commit,treeTruncated:true,total:2,nextOffset:1,files:[{path:"src/a.ts"}]});
    const second=await investigateGitHub({repo,commit},{action:"tree",offset:1},auth);
    expect(second).toMatchObject({total:2,nextOffset:null,files:[{path:"src/b.ts"}]});
    expect(requests.every(p=>!p.includes("/git/blobs/"))).toBe(true);
  });
  it("returns metadata without content coverage claims",async()=>{
    const {auth}=setup();
    expect(await investigateGitHub({repo,commit},{action:"info"},auth)).toMatchObject({metadata:{full_name:repo,private:true},visibleFiles:2,
      excludedEntries:4,coverage:"Tree metadata only; no content reviewed."});
  });
  it("returns actual line evidence from immutable verified blobs and marks partial reading",async()=>{
    const {auth}=setup();
    expect(await investigateGitHub({repo,commit},{action:"file",path:"src/a.ts",firstLine:2,lastLine:2},auth))
      .toMatchObject({file:{status:"READ",firstLine:2,lastLine:2,totalLines:3,lines:[{line:2,text:"NEEDLE present"}],full:false}});
  });
  it("batch reads refuse secrets and symlinks and only fetch permitted blobs",async()=>{
    const {auth,requests}=setup();
    expect(await investigateGitHub({repo,commit},{action:"files",paths:[".env","src/link.ts","src/a.ts","src/b.ts"]},auth))
      .toMatchObject({files:[{status:"SKIPPED",path:".env"},{status:"SKIPPED",path:"src/link.ts"},{status:"READ",path:"src/a.ts"},{status:"READ",path:"src/b.ts"}]});
    expect(requests.filter(p=>p.includes("/git/blobs/"))).toHaveLength(2);
  });
  it.each(["grep","search"] as const)("searches pinned files literally with path and line evidence (%s)",async action=>{
    const {auth}=setup();
    expect(await investigateGitHub({repo,commit},{action,query:"needle"},auth)).toMatchObject({
      reviewed:["src/a.ts","src/b.ts"],total:2,nextOffset:null,skipped:[],matchLimitReached:false,matches:[
        {path:"src/a.ts",line:2,text:"NEEDLE present"},{path:"src/b.ts",line:2,text:"needle SECOND"}]});
  });
  it("rejects scope injection and refuses revoked authorization, never falls back to public",async()=>{
    const {auth,mock}=setup();
    expect(githubInvestigationArgs.safeParse({action:"tree",repo:"other/private"}).success).toBe(false);
    expect(githubInvestigationArgs.safeParse({action:"file",path:"../.env"}).success).toBe(false);
    auth.ensureAuthorized.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(investigateGitHub({repo,commit},{action:"tree"},auth)).rejects.toThrow("GITHUB_NOT_AUTHORIZED");
    expect(mock).not.toHaveBeenCalled();
    auth.access.mockRejectedValueOnce(Error("GITHUB_RECONNECT"));
    await expect(investigateGitHub({repo,commit},{action:"tree"},auth)).rejects.toThrow("GITHUB_RECONNECT");
    expect(mock).not.toHaveBeenCalled();
  });
  it("does not expose blob content when its immutable hash no longer agrees",async()=>{
    const {auth,mock}=setup();
    mock.mockResolvedValueOnce(Response.json({sha:commit,commit:{tree:{sha:treeSha}}}))
      .mockResolvedValueOnce(Response.json({tree:fixture,truncated:false}))
      .mockResolvedValueOnce(Response.json({...alpha,content:Buffer.from("x".repeat(alpha.size)).toString("base64")}));
    await expect(investigateGitHub({repo,commit},{action:"file",path:"src/a.ts"},auth)).rejects.toThrow("GITHUB_NOT_AUTHORIZED");
  });
});
