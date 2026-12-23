import {expect,it,vi} from "vitest";
import {browserbaseConfig,renderBrowserbasePage} from "../../src/server/integrations/public-page/browserbase.js";

const env={BROWSERBASE_API_KEY:"fixture",BROWSERBASE_PROJECT_ID:"fixture-project",AION_BROWSERBASE_INCLUDED_USAGE:"1"};
const target="https://docs.openai.com/reference";

it("admits the included Browserbase project without a navigation policy, preserving explicit opt-out",()=>{
  expect(browserbaseConfig(env)).toMatchObject({key:"fixture",project:"fixture-project"});
  expect(browserbaseConfig({...env,AION_BROWSER_ENABLED:"0"})).toBeNull();
  expect(browserbaseConfig({...env,AION_BROWSERBASE_INCLUDED_USAGE:"0"})).toBeNull();
  expect(browserbaseConfig({...env,BROWSERBASE_RISK_POLICY_ID:"policy-1"})).toMatchObject({riskPolicy:"policy-1"});
});

it.each([undefined,"policy-1"])("creates and releases one live public session with optional policy %s",async(riskPolicy)=>{
  const render=vi.fn(async()=>({url:target,excerpt:"Public facts",checkedAt:"2026-12-22T00:00:00Z",coverage:"RENDERED_EXCERPT" as const}));
  const assertDestination=vi.fn(async()=>"1.1.1.1");
  const calls:Array<{url:string;body:Record<string,unknown>}>=[];
  const send:typeof fetch=async(input,init)=>{
    expect(assertDestination).toHaveBeenCalledWith(new URL(target));
    const payload=JSON.parse(String(init?.body)) as Record<string,unknown>;
    calls.push({url:String(input),body:payload});
    return calls.length===1?Response.json({id:"session-1",projectId:"fixture-project",connectUrl:"wss://connect.browserbase.com/session",...(riskPolicy?{riskPolicy:{id:riskPolicy}}:{})},{status:201}):new Response(null,{status:200});
  };
  expect(await renderBrowserbasePage(target,{...env,BROWSERBASE_RISK_POLICY_ID:riskPolicy},send,{assertDestination,render})).toMatchObject({coverage:"RENDERED_EXCERPT",excerpt:"Public facts"});
  expect(assertDestination).toHaveBeenCalledTimes(1);
  expect(calls).toHaveLength(2);
  expect(calls[0]?.body).toMatchObject({projectId:"fixture-project",timeout:60,keepAlive:false,proxies:false});
  expect(calls[0]?.body.browserSettings).toMatchObject({allowedDomains:["docs.openai.com"],solveCaptchas:false,recordSession:false,logSession:false,advancedStealth:false,ignoreCertificateErrors:false});
  if(riskPolicy)expect(calls[0]?.body.browserSettings).toHaveProperty("riskPolicyId",riskPolicy);
  else expect(calls[0]?.body.browserSettings).not.toHaveProperty("riskPolicyId");
  expect(render).toHaveBeenCalledWith("wss://connect.browserbase.com/session",new URL(target));
  expect(calls[1]).toEqual({url:"https://api.browserbase.com/v1/sessions/session-1",body:{status:"REQUEST_RELEASE"}});
});

it("rejects an unsafe public-page destination before creating a Browserbase session",async()=>{
  const send=vi.fn<typeof fetch>();
  const render=vi.fn(async()=>({status:"UNAVAILABLE" as const}));
  const assertDestination=vi.fn(async()=>{throw Error("PUBLIC_PAGE_DESTINATION_UNAVAILABLE");});
  expect(await renderBrowserbasePage(target,env,send,{assertDestination,render})).toEqual({status:"UNAVAILABLE"});
  expect(assertDestination).toHaveBeenCalledWith(new URL(target));
  expect(send).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
});

it.each([undefined,"different-policy"])("releases the session without rendering when the explicit policy is unconfirmed: %s",async(returnedPolicy)=>{
  const render=vi.fn(async()=>({status:"UNAVAILABLE" as const}));
  const send=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({id:"session-1",projectId:"fixture-project",connectUrl:"wss://connect.browserbase.com/session",
      ...(returnedPolicy?{riskPolicy:{id:returnedPolicy}}:{})},{status:201}))
    .mockResolvedValueOnce(new Response(null,{status:200}));
  expect(await renderBrowserbasePage(target,{...env,BROWSERBASE_RISK_POLICY_ID:"policy-1"},send,{
    assertDestination:async()=>"1.1.1.1",render,
  })).toEqual({status:"UNAVAILABLE"});
  expect(render).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[0]).toBe("https://api.browserbase.com/v1/sessions/session-1");
});
