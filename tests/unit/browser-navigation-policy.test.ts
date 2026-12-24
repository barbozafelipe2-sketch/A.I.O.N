import {expect,it,vi} from "vitest";
import {canonicalNavigationHosts,createNavigationPolicy,type PausedRequest} from "../../src/server/integrations/public-page/navigation-policy.js";
import {publicPageTarget,publicPageFromMessage} from "../../src/shared/contracts/public-page.js";
import {chooseResearchPage,localSearchLink,researchMode} from "../../src/server/chat/research-intent.js";

const target=new URL("https://www.instagram.com/share/fixture");
const request=(url:string,requestId="1",resourceType="Document",frameId="top",redirectedRequestId?:string,method="GET"):PausedRequest=>
  ({request:{url,method},requestId,resourceType,frameId,...(redirectedRequestId?{redirectedRequestId}:{})});
it("follows actual same-site no-credential redirects only, with exact initial URL",async()=>{
  const verify=vi.fn(async()=>true);
  const p=createNavigationPolicy(target,"top",verify);
  expect(await p.admit(request(target.href))).toBe(true);
  const next="https://instagram.com/reel/fixture?igsh=abc-12";
  expect(await p.admit(request(next,"2","Document","top","1"))).toBe(true);
  expect(verify).toHaveBeenCalledWith(new URL("https://instagram.com/"));
  expect(p.finalUrl()).toBe(next);
  expect(p.withinDocument("https://instagram.com/reel/fixture")).toBe(true);
  expect(p.finalUrl()).toBe("https://instagram.com/reel/fixture");
  expect(p.networkDocumentUrl()).toBe(next);
  expect(await p.admit(request("https://instagram.com/another","3"))).toBe(false);
  expect(p.blocked()).toBe(true);
  expect(canonicalNavigationHosts(new URL("https://docs.openai.com/foo"))).toEqual(["docs.openai.com"]);
});
it("rejects a substituted initial URL, unrelated redirects, unlinked redirects, credential queries and child frames",async()=>{
  for(const [url,previous,frame] of [
    ["https://evil.net","1","top"],["https://instagram.com/foo","wrong","top"],
    ["https://instagram.com/foo?access_token=secret","1","top"],["https://instagram.com/foo","1","child"],
    ["http://instagram.com/foo","1","top"],["https://127.0.0.1/foo","1","top"]
  ] as const){
    const p=createNavigationPolicy(target,"top",async()=>true);
    expect(await p.admit(request(target.href))).toBe(true);
    expect(await p.admit(request(url,"2","Document",frame,previous))).toBe(false);
  }
  const p=createNavigationPolicy(target,"top",async()=>true);
  expect(await p.admit(request("https://www.instagram.com/other"))).toBe(false);
});
it("loads public CDN assets and same-origin GET data including resource query params, still refuses external data/write/socket/private host",async()=>{
  const verify=vi.fn(async(url:URL)=>{if(url.hostname==="private.net")throw Error("private");return true;});
  const p=createNavigationPolicy(target,"top",verify);
  await p.admit(request(target.href));
  expect(await p.admit(request("https://cdn.public.net/app.js?v=89","a","Script"))).toBe(true);
  expect(await p.admit(request("https://cdn.public.net/style.css?build=9","b","Stylesheet"))).toBe(true);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(await p.admit(request("https://www.instagram.com/graphql?query=public","c","XHR"))).toBe(true);
  expect(await p.admit(request("https://cdn.public.net/collect","d","XHR"))).toBe(false);
  expect(await p.admit(request("https://www.instagram.com/submit","e","XHR","top",undefined,"POST"))).toBe(false);
  expect(await p.admit(request("https://private.net/worker.js","f","Script"))).toBe(false);
  expect(await p.admit(request("wss://www.instagram.com/socket","g","Other"))).toBe(false);
  expect(await p.admit(request("https://www.instagram.com/app.js","h","Script","child"))).toBe(false);
  expect(p.headers({Cookie:"private",Authorization:"Bearer X",Referer:target.href,Accept:"text/html"})).toEqual([{name:"Accept",value:"text/html"}]);
});
it("bounds successful redirects, requests and independently verified hosts",async()=>{
  const p=createNavigationPolicy(target,"top",async()=>true);
  await p.admit(request(target.href));
  for(let i=2;i<=5;i++)expect(await p.admit(request("https://www.instagram.com/"+i,String(i),"Document","top",String(i-1)))).toBe(true);
  expect(await p.admit(request("https://www.instagram.com/6","6","Document","top","5"))).toBe(false);
  const p2=createNavigationPolicy(target,"top",async()=>true);
  await p2.admit(request(target.href));
  for(let i=0;i<11;i++)expect(await p2.admit(request("https://asset"+i+".net/a.js","a"+i,"Script"))).toBe(true);
  expect(await p2.admit(request("https://asset12.net/a.js","bad","Script"))).toBe(false);
  const p3=createNavigationPolicy(target,"top",async()=>true);
  await p3.admit(request(target.href));
  for(let i=0;i<63;i++)expect(await p3.admit(request(target.origin+"/a.js","a"+i,"Script"))).toBe(true);
  expect(await p3.admit(request(target.origin+"/a.js","last","Script"))).toBe(false);
});
it("admits only narrow public query URLs and excludes credential-bearing URLs",()=>{
  expect(publicPageFromMessage("Abra https://www.instagram.com/share/fixture?igsh=b2_abc")).toContain("igsh=b2_abc");
  expect(publicPageTarget("https://www.instagram.com/share/fixture?token=secret")).toBeNull();
  expect(publicPageTarget("https://www.instagram.com/share/fixture?igsh=one&igsh=two")).toBeNull();
  expect(publicPageTarget("https://www.google.com/search?q=minha+senha")).toBeNull();
  expect(publicPageTarget("https://evil.net/search?q=public")).toBeNull();
});
it("locates actual provider discovery URLs, and treats a Maps launch link only as a public shortcut",()=>{
  const query="agências de seguros North Miami";
  expect(researchMode.parse("LOCATE_PLACES")).toBe("LOCATE_PLACES");
  const evidence={summary:false,hasExcerpts:false};
  const site={url:"https://agency.sample.org/north-miami",discoveryOnly:true};
  expect(chooseResearchPage([site],"LOCATE_PLACES",{summary:true,hasExcerpts:true},[])).toEqual({url:site.url,trigger:"SEARCH_INSUFFICIENT"});
  expect(chooseResearchPage([site],"LOCATE_PLACES",evidence,[])).toEqual({url:site.url,trigger:"SEARCH_INSUFFICIENT"});
  expect(chooseResearchPage([],"LOCATE_PLACES",evidence,[])).toBeNull();
  const url=new URL(localSearchLink(query)!);
  expect(url.hostname).toBe("www.google.com");
  expect(url.pathname).toBe("/maps/search/");
  expect(url.searchParams.get("query")).toBe(query);
  expect(publicPageTarget(url.href)?.href).toBe(url.href);
  expect(localSearchLink("minha senha")).toBeNull();
});

it("permits exactly one observed same-origin public follow and rejects any unbound follow",async()=>{
  const p=createNavigationPolicy(target,"top",async()=>true);
  expect(await p.admit(request(target.href))).toBe(true);
  expect(p.permitObservedLink("https://unrelated.net/locations")).toBe(false);
  expect(p.permitObservedLink(target.href)).toBe(false);
  expect(p.permitObservedLink(target.origin+"/locations")).toBe(true);
  expect(await p.admit(request(target.origin+"/locations","2"))).toBe(true);
  expect(p.finalUrl()).toBe(target.origin+"/locations");
  expect(p.permitObservedLink(target.origin+"/locations/miami")).toBe(false);
  expect(await p.admit(request(target.origin+"/submit","3"))).toBe(false);
});
it("ranks only informational rendered links after local intent, no form mutation or credentials",async()=>{
  const {chooseObservedLocalLink,inspectObservedLinks,inspectObservedFields}=await import("../../src/server/integrations/public-page/observed-navigation.js");
  const links=[{url:target.origin+"/checkout",label:"Find an Agent"},
    {url:"https://unrelated.net/agents",label:"Find an Agent"},{url:target.origin+"/login",label:"Locations"},
    {url:target.origin+"/agency-locator",label:"Find an Agent"},{url:target.origin+"/secret?token=secret",label:"Locations"}];
  expect(chooseObservedLocalLink(links,target,"Welcome to our website.")).toEqual(links[3]);
  expect(chooseObservedLocalLink(links,target,"Visit our office at 123 Market Street.")).toBeNull();
  expect(inspectObservedLinks(links,target)).toEqual([links[3]]);
  const fields=[{label:"ZIP code",name:"postal",type:"search"},{label:"Card number",name:"card",type:"text"},
    {label:"Password",name:"pw",type:"password"},{label:"Email",name:"email",type:"email"},{label:"Internal",name:"csrf",type:"hidden"}];
  expect(inspectObservedFields(fields)).toEqual([fields[0],fields[3]]);
});
it("only performs an unambiguous same-origin public GET directory search with literal authorized values",async()=>{
  const {choosePublicDirectorySearch}=await import("../../src/server/integrations/public-page/observed-navigation.js");
  const form={action:target.origin+"/agent-locator",method:"get",field:{label:"ZIP code",name:"zip",type:"search"},controlCount:1};
  const goal={kind:"LOCATE_PLACES" as const,query:"insurance agencies North Miami 33161"};
  const search=choosePublicDirectorySearch([form],target,goal)!;
  expect(search.url).toEqual(target.origin+"/agent-locator?zip=33161");
  expect(choosePublicDirectorySearch([form],target,{...goal,query:"insurance agencies North Miami"})).toBeNull();
  for(const change of [{method:"post"},{controlCount:2},{action:"https://unrelated.net/agent-locator"},{action:target.origin+"/checkout"}])
    expect(choosePublicDirectorySearch([{...form,...change}],target,goal)).toBeNull();
  expect(choosePublicDirectorySearch([form],target,{...goal,query:"minha senha 33161"})).toBeNull();
  const p=createNavigationPolicy(target,"top",async()=>true);
  expect(await p.admit(request(target.href))).toBe(true);
  expect(p.permitObservedSearch(search.url,search.action,search.field)).toBe(true);
  expect(await p.admit(request(search.url,"2"))).toBe(true);
  expect(p.finalUrl()).toBe(search.url);
  expect(p.permitObservedSearch(search.url,search.action,search.field)).toBe(false);
  expect(await p.admit(request(target.origin+"/agent-locator?zip=99999","3"))).toBe(false);
});

it("binds a public city/ZIP locator field to a literal locality from the selected authorized query",async()=>{
  const {publicSearchLocality}=await import("../../src/server/chat/research-intent.js");
  const {choosePublicDirectorySearch}=await import("../../src/server/integrations/public-page/observed-navigation.js");
  const query="agências de seguros em North Miami";
  expect(publicSearchLocality(query,"North Miami")).toBe("North Miami");
  expect(publicSearchLocality(query,"Miami Beach")).toBeNull();
  expect(publicSearchLocality(query,"my home")).toBeNull();
  const form={action:target.origin+"/agent-locator",method:"get",field:{label:"City or ZIP code",name:"location",type:"search"},controlCount:1};
  const goal={kind:"LOCATE_PLACES" as const,query,locality:"North Miami"};
  const result=choosePublicDirectorySearch([form],target,goal);
  expect(result?.url).toBe(target.origin+"/agent-locator?location=North+Miami");
  expect(choosePublicDirectorySearch([form],target,{...goal,locality:"Aventura"})).toBeNull();
  expect(choosePublicDirectorySearch([form],target,goal,"Agency at 123 Market Street")).toBeNull();
});
