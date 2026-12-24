import {describe,expect,it} from "vitest";
import {chatRepositoryRead,publicRepositoryFromMessage} from "../../src/shared/contracts/github-audit.js";
import {githubLinkConfig,githubLinkStateHash,sealGitHubLink,openGitHubLink,linkedRepoRequest} from "../../src/server/integrations/github/linked-account.js";

describe("GitHub repository link in the composer",()=>{
  it.each(["https://github.com/example/aion","Audita o repositório https://github.com/example/aion.git","Review this repo https://github.com/example/aion"])(
    "accepts the explicit public repository request %s",text=>expect(publicRepositoryFromMessage(text)).toBe("example/aion"));
  it.each(["Confira este PR https://github.com/example/aion/pull/1","https://evil.example/github.com/example/aion",
    "https://github.com/example/aion?token=abc","https://github.com/example/..","https://github.com/example/aion#anchor",
    "compare https://github.com/example/aion com outra coisa"])("does not trigger on %s",text=>expect(publicRepositoryFromMessage(text)).toBeNull());
  it.each(["O que eu preciso saber antes de contribuir nesse projeto? https://github.com/example/aion",
    "Compared with our earlier design, what stands out in (https://github.com/example/aion)?",
    "¿Qué dependencias utiliza [este proyecto](https://github.com/example/aion)?",
    "O que o projeto faz? https://github.com/example/aion."])(
    "offers an optional source for %s",
    text=>expect(chatRepositoryRead(text)).toEqual({repo:"example/aion",dispatchMode:"ON_REQUEST"}));
  it.each(["https://github.com/example/aion/pull/1","Veja https://github.com/example/aion/tree/main",
    "Leia https://github.com/example/aion?token=fixture",
    "Compare https://github.com/example/aion com https://github.com/other/repo",
    "https://example.com/github.com/example/aion",
    "> https://github.com/example/aion"])(
    "does not offer an ambiguous or unsupported source in %s",
    text=>expect(chatRepositoryRead(text)).toBeNull());
  it("keeps bare links compatible with the existing automatic first-pass receipt",()=>{
    expect(chatRepositoryRead("https://github.com/example/aion"))
      .toEqual({repo:"example/aion",dispatchMode:"BEFORE_BRAIN"});
  });
  it("binds a linked file and requested lines without substituting a snapshot",()=>{
    expect(chatRepositoryRead("Confira https://github.com/example/aion/blob/main/src/app.ts#L5-L12"))
      .toEqual({repo:"example/aion",dispatchMode:"ON_REQUEST",file:{ref:"main",path:"src/app.ts",firstLine:5,lastLine:12}});
    expect(chatRepositoryRead("https://github.com/example/aion/blob/main/../secret.ts")).toBeNull();
    expect(chatRepositoryRead("https://github.com/example/aion/blob/main/src/a.ts#L12-L5")).toBeNull();
  });
  it("pins reads to an exact commit and rejects path traversal",()=>{
    const base={action:"file",repo:"example/aion",commit:"a".repeat(40)};
    expect(linkedRepoRequest.safeParse({...base,path:"src/app.ts"}).success).toBe(true);
    expect(linkedRepoRequest.safeParse({...base,path:"../private"}).success).toBe(false);
    expect(linkedRepoRequest.safeParse({...base,commit:"main",path:"src/app.ts"}).success).toBe(false);
  });
});
describe("GitHub App link credential boundary",()=>{
  const env={AION_GITHUB_LINK_CLIENT_ID:"fixture-client",AION_GITHUB_LINK_CLIENT_SECRET:"fixture-server",
    AION_GITHUB_LINK_APP_SLUG:"fixture-app",OAUTH_ACTIVE_VERSION:"fixture"};
  const keys=JSON.stringify({fixture:Buffer.alloc(32,7).toString("base64")});
  it("encrypts expiring tokens and makes ciphertext unusable for another owner or app",()=>{
    const c=githubLinkConfig("https://fixture.invalid",keys,env)!;
    const token={login:"fixture-login",access:"ghu_"+"a".repeat(32),refresh:"ghr_"+"b".repeat(32),expiresAt:1_800_000_000_000};
    const row={ciphertext:sealGitHubLink("owner-1",c,token),key_version:c.version};
    expect(row.ciphertext).not.toContain(token.access);
    expect(openGitHubLink("owner-1",c,row)).toEqual(token);
    expect(()=>openGitHubLink("owner-2",c,row)).toThrow();
    expect(()=>openGitHubLink("owner-1",{...c,clientId:"other"},row)).toThrow();
  });
  it("binds authorization state to both the AION session and the GitHub App",()=>{
    const f=githubLinkStateHash("owner","session-a","app","nonce");
    expect(f).not.toBe(githubLinkStateHash("owner","session-b","app","nonce"));
    expect(f).not.toBe(githubLinkStateHash("owner","session-a","other","nonce"));
  });
});

import {activeGitHubGrant,permittedGitHubSnapshot,publicGitHubSnapshot} from "../../src/server/integrations/github/linked-account.js";
import {afterEach,vi} from "vitest";
afterEach(()=>vi.unstubAllGlobals());
describe("public GitHub read receipts",()=>{
  const pinned="a".repeat(40),treeSha="b".repeat(40);
  it("does not send a token, pins file reads, and omits sensitive paths",async()=>{
    const seen:string[]=[];
    const tree={truncated:false,tree:[
      {path:"README.md",type:"blob",mode:"100644",size:4},{path:"src/a.ts",type:"blob",mode:"100644",size:4},
      {path:"deploy.pem",type:"blob",mode:"100644",size:4},{path:"src/linked.ts",type:"blob",mode:"120000",size:4},
    ]};
    vi.stubGlobal("fetch",vi.fn(async(url:URL,init:RequestInit)=>{
      expect(url.origin).toBe("https://api.github.com");
      expect(new Headers(init.headers).has("authorization")).toBe(false);
      expect(init.redirect).toBe("error");
      seen.push(url.pathname+url.search);
      if(url.pathname.endsWith("/commits/main"))return Response.json({sha:pinned,commit:{tree:{sha:treeSha}}});
      if(url.pathname.endsWith(treeSha))return Response.json(tree);
      if(url.pathname.includes("/contents/")){
        expect(url.searchParams.get("ref")).toBe(pinned);
        return Response.json({type:"file",path:url.pathname.split("/contents/")[1],size:4,encoding:"base64",
          content:Buffer.from("test").toString("base64")});
      }
      return Response.json({default_branch:"main",private:false});
    }));
    const evidence=await publicGitHubSnapshot("example/aion");
    expect(evidence).toMatchObject({commit:pinned,filesInTree:4,mode:"FIRST_PASS_ONLY",files:[
      {path:"README.md",excerpt:"1: test",full:true},{path:"src/a.ts",excerpt:"1: test",full:true},
    ]});
    expect(seen.some(x=>x.includes("deploy.pem")||x.includes("linked.ts"))).toBe(false);
  });
  it("never attempts file reads for a private repository through the public path",async()=>{
    const request=vi.fn(async()=>Response.json({default_branch:"main",private:true}));
    vi.stubGlobal("fetch",request);
    await expect(publicGitHubSnapshot("example/private")).rejects.toThrow("GITHUB_NOT_AUTHORIZED");
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("repository access from the GitHub App, without a local list",()=>{
  it("reads a private repo whenever GitHub grants access through the linked account",async()=>{
    const pinned="c".repeat(40),root="d".repeat(40);
    const fetchGitHub=vi.fn(async(url:URL,init:RequestInit)=>{
      expect(url.origin).toBe("https://api.github.com");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer authorized-fixture");
      if(url.pathname.endsWith("/commits/main"))return Response.json({sha:pinned,commit:{tree:{sha:root}}});
      if(url.pathname.endsWith(root))return Response.json({truncated:false,tree:[]});
      return Response.json({default_branch:"main",private:true});
    });
    vi.stubGlobal("fetch",fetchGitHub);
    await expect(permittedGitHubSnapshot("some-other-org/not-locally-listed",async()=>"authorized-fixture"))
      .resolves.toMatchObject({repo:"some-other-org/not-locally-listed",commit:pinned,mode:"FIRST_PASS_ONLY"});
    expect(fetchGitHub).toHaveBeenCalledTimes(3);
  });

  it("cannot read a private repo after GitHub denies it",async()=>{
    const fetchGitHub=vi.fn(async(_url:URL,init:RequestInit)=>{
      const linked=new Headers(init.headers).has("authorization");
      return Response.json({message:"Not found"},{status:linked?403:404});
    });
    vi.stubGlobal("fetch",fetchGitHub);
    await expect(permittedGitHubSnapshot("example/not-granted",async()=>"fixture")).rejects.toThrow("GITHUB_NOT_AUTHORIZED");
    expect(fetchGitHub).toHaveBeenCalledTimes(2);
  });

  it("uses a stable owner-scoped grant marker for rechecking receipts",async()=>{
    const env={AION_GITHUB_LINK_CLIENT_ID:"aion-client",AION_GITHUB_LINK_CLIENT_SECRET:"fixture",
      AION_GITHUB_LINK_APP_SLUG:"aion-app",OAUTH_ACTIVE_VERSION:"fixture"};
    const cfg=githubLinkConfig("https://fixture.invalid",JSON.stringify({fixture:Buffer.alloc(32,7).toString("base64")}),env)!;
    const marker="b39b3c47-aad1-470c-b86b-ce7d5da825e5";
    const query=vi.fn().mockResolvedValueOnce({rows:[{link_id:marker}]}).mockResolvedValueOnce({rows:[]});
    const db={query} as unknown as Parameters<typeof activeGitHubGrant>[0];
    await expect(activeGitHubGrant(db,"owner",cfg,true)).resolves.toBe(marker);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("revoked_at IS NULL FOR SHARE"),["owner","aion-client"]);
    await expect(activeGitHubGrant(db,"different-owner",cfg)).resolves.toBeNull();
  });
});
