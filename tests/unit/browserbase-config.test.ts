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

it("creates and releases one ordinary session without riskPolicyId and hands only a pinned snapshot to CDP",async()=>{
  const snapshot=vi.fn(async()=>"<html><body>Public facts</body></html>");
  const render=vi.fn(async()=>({url:target,mediaType:"text/html" as const,excerpt:"Public facts",checkedAt:"2026-12-22T00:00:00Z",coverage:"EXCERPT_ONLY" as const}));
  const assertDestination=vi.fn(async()=>"1.1.1.1");
  const calls:Array<{url:string;body:Record<string,unknown>}>=[];
  const send:typeof fetch=async(input,init)=>{
    const payload=JSON.parse(String(init?.body)) as Record<string,unknown>;
    calls.push({url:String(input),body:payload});
    return calls.length===1?Response.json({id:"session-1",projectId:"fixture-project",connectUrl:"wss://connect.browserbase.com/session"},{status:201}):new Response(null,{status:200});
  };
  expect(await renderBrowserbasePage(target,env,send,{snapshot,assertDestination,render})).toMatchObject({coverage:"EXCERPT_ONLY",excerpt:"Public facts"});
  expect(snapshot).toHaveBeenCalledWith(target);
  expect(assertDestination).not.toHaveBeenCalled();
  expect(calls).toHaveLength(2);
  expect(calls[0]?.body.browserSettings).not.toHaveProperty("riskPolicyId");
  expect(calls[0]?.body.browserSettings).toMatchObject({allowedDomains:["docs.openai.com"],solveCaptchas:false,recordSession:false});
  expect(render).toHaveBeenCalledWith("wss://connect.browserbase.com/session",new URL(target),"<html><body>Public facts</body></html>");
  expect(calls[1]).toEqual({url:"https://api.browserbase.com/v1/sessions/session-1",body:{status:"REQUEST_RELEASE"}});
});
