import {afterEach,expect,it,vi} from "vitest";
import read from "../../netlify/functions/integration-read";
import {issueCsrfToken} from "../../src/server/auth/session";

const fixture=vi.hoisted(()=>{
  const query=async()=>({rows:[{id:"owner",n:0}]});
  const authPool={query,connect:async()=>({query,release(){}})};
  const config={appOrigin:"https://example.test",sessionSecret:"fixture",ownerGoogleSub:"owner"};
  return {auth:{rt:{authPool,config},principal:{userId:"owner"},session:{id:"session",reauthenticatedAt:Date.now()}},
    anonymous:vi.fn(async()=>({mode:"public"})),linked:vi.fn(async()=>({mode:"linked"}))};
});
vi.mock("../../src/server/http/handler",async original=>({
  ...await original<typeof import("../../src/server/http/handler")>(),
  requireSession:async()=>({authed:fixture.auth}),
}));
vi.mock("../../src/server/integrations/github/linked-account",()=>({
  githubLinkConfig:()=>({}),activeGitHubGrant:async()=>"link",
  publicGitHubSnapshot:fixture.anonymous,permittedGitHubSnapshot:fixture.linked,linkedGitHub:()=>({}),
}));
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();});
it.each(["github.publicSnapshot","github.repositorySnapshot"])("routes %s without an installation token",async action=>{
  vi.stubEnv("AION_INTEGRATION_READS_ENABLED","1").stubEnv("AION_CHAT_PUBLIC_GITHUB_ENABLED","1");
  const origin=fixture.auth.rt.config.appOrigin;
  const request=()=>new Request(origin+"/api/v1/integrations/read",{method:"POST",
    headers:{origin,"content-type":"application/json","x-csrf-token":issueCsrfToken("fixture","session")},
    body:JSON.stringify({action,repo:"owner/demo"})});
  const res=await read(request());
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({data:{result:{mode:action==="github.publicSnapshot"?"public":"linked"}}});
  vi.stubEnv("AION_CHAT_PUBLIC_GITHUB_ENABLED","0");
  expect((await read(request())).status).toBe(503);
  expect(fixture.anonymous.mock.calls.length+fixture.linked.mock.calls.length).toBe(1);
});
