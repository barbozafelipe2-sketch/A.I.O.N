import {afterEach,expect,it,vi} from "vitest";
import {renderBrowserbasePage} from "../../src/server/integrations/public-page/browserbase.js";
import {pageEvidence} from "../../src/server/integrations/public-page/browser.js";

const env={BROWSERBASE_API_KEY:"fixture",BROWSERBASE_PROJECT_ID:"fixture-project",AION_BROWSERBASE_INCLUDED_USAGE:"1"};
const target="https://www.instagram.com/share/fixture",redirect="https://www.instagram.com/reel/fixture";
type Command={id:number;method:string;sessionId?:string;params:Record<string,unknown>};

function simulate(status=200,redirectTarget=redirect,follow=false,formSearch=false){
  const commands:Command[]=[];
  let final=target;const directory=target.slice(0,target.indexOf("/share"))+"/locations";const searchUrl=directory+"?zip=33161";
  class Socket extends EventTarget {
    static OPEN=1;static CONNECTING=0;
    readyState=0;
    constructor(_url:string){super();queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new Event("open"));});}
    message(data:unknown){queueMicrotask(()=>this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(data)})));}
    event(method:string,params:unknown){this.message({method,sessionId:"page",params});}
    send(raw:string){
      const cmd=JSON.parse(raw) as Command;commands.push(cmd);
      const reply=(result:unknown={})=>this.message({id:cmd.id,sessionId:cmd.sessionId,result});
      switch(cmd.method){
        case "Target.getTargets":return reply({targetInfos:[{type:"page",targetId:"target",url:"about:blank"}]});
        case "Target.attachToTarget":return reply({sessionId:"page"});
        case "Page.getFrameTree":return reply({frameTree:{frame:{id:"root"}}});
        case "Page.navigate":
          if(cmd.params.url===searchUrl)
            this.event("Fetch.requestPaused",{requestId:"directory-search",frameId:"root",resourceType:"Document",request:{url:searchUrl,method:"GET"}});
          else if(cmd.params.url===directory)
            this.event("Fetch.requestPaused",{requestId:"follow",frameId:"root",resourceType:"Document",request:{url:directory,method:"GET"}});
          else this.event("Fetch.requestPaused",{requestId:"initial",frameId:"root",resourceType:"Document",request:{url:target,method:"GET",headers:{Cookie:"fixture"}}});
          return reply({frameId:"root"});
        case "Fetch.continueRequest":
          reply();
          if(cmd.params.requestId==="initial"){
            this.event("Fetch.requestPaused",{requestId:"redirect",redirectedRequestId:"initial",frameId:"root",resourceType:"Document",request:{url:redirectTarget,method:"GET"}});
          }else if(cmd.params.requestId==="redirect"){
            final=redirectTarget;
            this.event("Network.responseReceived",{type:"Document",frameId:"root",response:{url:final,status}});
          }else if(cmd.params.requestId==="follow"){
            final=directory;
            this.event("Network.responseReceived",{type:"Document",frameId:"root",response:{url:final,status}});
          }else if(cmd.params.requestId==="directory-search"){
            final=searchUrl;
            this.event("Network.responseReceived",{type:"Document",frameId:"root",response:{url:final,status}});
          }
          return;
        case "Fetch.failRequest": final="https://www.browserbase.com/navigation-blocked";return reply();
        case "Runtime.evaluate":
          return reply({result:{value:{url:final,excerpt:status===403?"Access denied":follow&&final!==directory&&final!==searchUrl?"Welcome to the insurance website.":formSearch&&final===directory?"Find your local office.":"Agência de Seguros Fixture, 123 Market St, North Miami",ready:"complete",password:false,challenge:false,
            links:follow&&final!==directory&&final!==searchUrl?[{url:directory,label:"Find an Agent"}]:[],
            fields:final===directory?[{name:"postal",label:"ZIP code",type:"search"}]:[],
            searchForms:formSearch&&final===directory?[{action:directory,method:"get",controlCount:1,field:{name:"zip",label:"ZIP code",type:"search"}}]:[]}}});
        default:return reply();
      }
    }
    close(){this.readyState=3;this.dispatchEvent(new Event("close"));}
  }
  vi.stubGlobal("WebSocket",Socket);
  const send=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({id:"session-1",projectId:"fixture-project",connectUrl:"wss://connect.browserbase.com/session"},{status:201}))
    .mockResolvedValueOnce(new Response(null,{status:200}));
  return {commands,send};
}
afterEach(()=>vi.unstubAllGlobals());
it("real CDP adapter observes redirected DOM, strips cookies, and releases exactly one session",async()=>{
  const {commands,send}=simulate();
  const result=await renderBrowserbasePage(target,env,send,{assertDestination:async()=>"1.1.1.1"});
  expect(result).toMatchObject({url:redirect,requestedUrl:target,coverage:"RENDERED_EXCERPT",excerpt:"Agência de Seguros Fixture, 123 Market St, North Miami"});
  expect(commands.filter(c=>c.method==="Page.navigate")).toHaveLength(1);
  expect(commands.find(c=>c.method==="Fetch.continueRequest"&&c.params.requestId==="initial")?.params.headers).toEqual([]);
  expect(commands.find(c=>c.method==="Target.setAutoAttach")?.params.waitForDebuggerOnStart).toBe(true);
  expect(commands.find(c=>c.method==="Network.setBlockedURLs")?.params.urls).toContain("wss://*");
  expect(send).toHaveBeenCalledTimes(2);
},10000);
it("real CDP adapter refuses HTTP 403 and unrelated redirects without reading invented content",async()=>{
  for(const [status,link] of [[403,redirect],[200,"https://unrelated.net/path"]] as const){
    const {send}=simulate(status,link);
    expect(await renderBrowserbasePage(target,env,send,{assertDestination:async()=>"1.1.1.1"})).toEqual({status:"BROWSER_ACCESS_RESTRICTED"});
    expect(send).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  }
},15000);
it("legacy external renderer still stops for login, never falls back to static read",async()=>{
  const read=vi.fn();
  const send=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({status:"LOGIN_REQUIRED",finalUrl:target,costMicros:0,isolated:true}));
  expect(await pageEvidence(target,{AION_BROWSER_ENDPOINT:"https://renderer.example.net",AION_BROWSER_TOKEN:"fixture"},read,send,true)).toEqual({status:"LOGIN_REQUIRED"});
  expect(read).not.toHaveBeenCalled();
});

it("local search intent follows one visible same-site directory link within the same CDP session",async()=>{
  const {commands,send}=simulate(200,redirect,true);
  const result=await renderBrowserbasePage(target,env,send,{assertDestination:async()=>"1.1.1.1"},{kind:"LOCATE_PLACES",query:"North Miami insurance agencies"});
  expect(result).toMatchObject({url:"https://www.instagram.com/locations",requestedUrl:target,coverage:"RENDERED_EXCERPT",
    priorPage:{url:redirect,excerpt:"Welcome to the insurance website."},observedFormFields:[{name:"postal",label:"ZIP code",type:"search"}],
    excerpt:"Agência de Seguros Fixture, 123 Market St, North Miami"});
  expect(commands.filter(c=>c.method==="Page.navigate")).toHaveLength(2);
  expect(send).toHaveBeenCalledTimes(2);
},10000);
 
it("the same session executes only a visible GET local-directory search using the approved ZIP",async()=>{
  const {commands,send}=simulate(200,redirect,true,true);
  const result=await renderBrowserbasePage(target,env,send,{assertDestination:async()=>"1.1.1.1"},{kind:"LOCATE_PLACES",query:"North Miami insurance agencies 33161"});
  expect(result).toMatchObject({url:"https://www.instagram.com/locations?zip=33161",publicDirectorySearch:true,coverage:"RENDERED_EXCERPT",
    priorPage:{url:"https://www.instagram.com/locations",excerpt:"Find your local office."}});
  expect(commands.filter(c=>c.method==="Page.navigate").map(c=>c.params.url)).toEqual([target,"https://www.instagram.com/locations","https://www.instagram.com/locations?zip=33161"]);
  expect(send).toHaveBeenCalledTimes(2);
},10000);
