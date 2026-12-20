import {readFileSync} from "node:fs";
import {URL} from "node:url";
import {runInNewContext} from "node:vm";
import {describe,expect,it} from "vitest";

const {Request,Response}=globalThis;

const src=readFileSync(new URL("../../public/sw.js",import.meta.url),"utf8").replace("/*__AION_BUNDLE_PRECACHE__*/ []",JSON.stringify(["/assets/main-abc.js","/assets/main-abc.css"]));
const base="https://fixture.invalid";
class FixtureRequest extends Request{constructor(path,opts){super(new URL(path,base),opts);}}
function harness({badBundle=false}={}){
  const routes=new Map(),stored=new Map(),fetched=[];
  const cache={
    addAll:async requests=>{for(const r of requests)stored.set(new URL(r.url).pathname,new Response("Shell offline",{headers:{"content-type":"text/html"}}));},
    put:async (r,res)=>stored.set(typeof r==="string"?r:new URL(r.url).pathname,res),
    match:async r=>stored.get(typeof r==="string"?r:new URL(r.url).pathname)?.clone(),
  };
  let online=true;
  runInNewContext(src,{self:{location:{origin:base},addEventListener:(name,fn)=>routes.set(name,fn)},URL,Request:FixtureRequest,Response,
    caches:{open:async()=>cache},fetch:async req=>{
      if(!online)throw new TypeError("Offline fixture");
      const path=new URL(req.url).pathname;fetched.push(path);
      return new Response("asset",{headers:{"content-type":badBundle?"text/html":path.endsWith(".css")?"text/css":"text/javascript"}});
    }});
  return {
    stored,fetched,offline:()=>{online=false;},
    install(){let job;routes.get("install")({waitUntil:p=>{job=p;}});return job;},
    request(path,mode="same-origin",method="GET"){
      let result;routes.get("fetch")({request:{url:base+path,method,mode},waitUntil:()=>{},respondWith:p=>{result=p;}});return result;
    },
  };
}
describe("public offline shell stays independent of private API responses",()=>{
  it("precaches versioned boot and lazy assets and serves them offline",async()=>{
    const app=harness();await app.install();app.offline();
    expect(app.fetched).toEqual(["/assets/main-abc.js","/assets/main-abc.css"]);
    expect(await (await app.request("/chat","navigate")).text()).toBe("Shell offline");
    expect(await (await app.request("/assets/main-abc.js")).text()).toBe("asset");
    expect(await (await app.request("/assets/main-abc.css")).text()).toBe("asset");
    for(const path of ["/api/session","/api/v1/chat/messages","/.netlify/functions/private","/release.json","/assets/unlisted"])expect(app.request(path)).toBeUndefined();
    expect(app.request("/assets/main-abc.js","same-origin","POST")).toBeUndefined();
  });
  it("does not install a release bundle if a missing JS/CSS URL returns HTML",async()=>{
    const app=harness({badBundle:true});await expect(app.install()).rejects.toThrow("Offline bundle incomplete");
    expect(app.stored.size).toBe(0);
  });
});
