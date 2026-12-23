import {afterEach,expect,it,vi} from "vitest";
import {issueCsrfToken} from "../../src/server/auth/session.js";
import workspace from "../../netlify/functions/workspace.js";

const f=vi.hoisted(()=>({auth:vi.fn(),owner:vi.fn(),query:vi.fn()}));
vi.mock("../../src/server/http/handler.js",()=>({
  requireSession:f.auth,
  safeHandler:(_path:string,handler:(req:Request)=>Promise<Response>)=>handler,
  newRequestId:()=>"fixture",
  fail:(status:number,code:string)=>Response.json({code},{status}),
  ok:(data:unknown)=>Response.json({data}),
}));
vi.mock("../../src/server/auth/identity.js",async load=>({...await load<typeof import("../../src/server/auth/identity.js")>(),lookupOwner:f.owner}));

const origin="https://fixture.invalid",secret="fixture-secret",session="fixture-session";
const request=(body:unknown,requestOrigin=origin)=>new Request(origin+"/api/v1/workspace",{
  method:"POST",headers:{origin:requestOrigin,"content-type":"application/json","x-csrf-token":issueCsrfToken(secret,session)},
  body:JSON.stringify(body),
});
afterEach(()=>vi.resetAllMocks());
it("binds Workspace to active owner, origin, and actual bounded body before any provider request",async()=>{
  f.auth.mockResolvedValue({authed:{principal:{userId:"owner"},session:{id:session,reauthenticatedAt:Date.now()},
    rt:{authPool:{query:f.query},config:{appOrigin:origin,sessionSecret:secret,ownerGoogleSub:"subject"}}}});
  const network=vi.spyOn(globalThis,"fetch").mockRejectedValue(Error("FIXTURE_NETWORK_FORBIDDEN"));
  try{
    f.owner.mockResolvedValue(undefined);
    expect((await workspace(request({service:"drive",action:"connect"}))).status).toBe(403);
    f.owner.mockResolvedValue({id:"owner"});
    expect((await workspace(request({service:"drive",action:"connect"},"https://other.invalid"))).status).toBe(403);
    expect((await workspace(request({service:"drive",action:"verify",extra:"x".repeat(3000)}))).status).toBe(400);
    expect(network).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
  }finally{network.mockRestore();}
});
