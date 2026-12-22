import {Resolver} from "node:dns/promises";
import {request as httpsRequest} from "node:https";
import {BlockList,isIP} from "node:net";
import {parse,type DefaultTreeAdapterTypes} from "parse5";
import {publicPageTarget} from "../../../shared/contracts/public-page.js";

const responseLimit=256*1024;
const evidenceLimit=3_400;
const outboundDeadline=8_000;

const special=new BlockList();
for(const [address,bits] of [
  ["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],
  ["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.88.99.0",24],["192.168.0.0",16],
  ["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",3],
] as const)special.addSubnet(address,bits,"ipv4");

type MediaType="text/html"|"text/plain"|"text/markdown"|"application/json"|"text/csv";
const mediaTypes=new Set<string>(["text/html","text/plain","text/markdown","application/json","text/csv"]);
type PageResponse={body:Uint8Array;mediaType:MediaType};
type ResolverFn=(hostname:string)=>Promise<readonly string[]>;
type RequestPage=(url:URL,address:string)=>Promise<PageResponse>;

function permittedMediaType(value:string|undefined):MediaType|null{
  if(!value)return null;
  const [type,...parameters]=value.toLowerCase().split(";");
  if(!mediaTypes.has(type!.trim()))return null;
  const charset=parameters.find(parameter=>parameter.trim().startsWith("charset"));
  if(charset&&!/^\s*charset\s*=\s*"?utf-8"?\s*$/.test(charset))return null;
  return type!.trim() as MediaType;
}

function fetchPinned(url:URL,address:string):Promise<PageResponse>{
  return new Promise((resolve,reject)=>{
    // No redirects, proxies, cookies, authorization or dynamic lookups. The
    // TLS name remains the user-supplied host; only the socket address is pinned.
    const req=httpsRequest(url,{method:"GET",agent:false,family:4,
      signal:AbortSignal.timeout(outboundDeadline),
      lookup:(host,_opts,done)=>{
        if(host!==url.hostname){done(Object.assign(Error("PUBLIC_PAGE_HOST_MISMATCH"),{code:"EINVAL"}),"",4);return;}
        done(null,address,4);
      },headers:{accept:[...mediaTypes].join(", "), "accept-encoding":"identity"}},res=>{
      const collect=async()=>{
        const type=permittedMediaType(res.headers["content-type"]);
        const encoding=res.headers["content-encoding"];
        if(res.statusCode!==200||!type||(encoding&&encoding!=="identity")||
          Number(res.headers["content-length"])>responseLimit){
          res.destroy();
          throw Error("PUBLIC_PAGE_RESPONSE_UNAVAILABLE");
        }
        const parts:Buffer[]=[];
        let size=0;
        for await(const part of res){
          const bytes=Buffer.from(part as Uint8Array);
          size+=bytes.byteLength;
          if(size>responseLimit){res.destroy();throw Error("PUBLIC_PAGE_TOO_LARGE");}
          parts.push(bytes);
        }
        return {mediaType:type,body:Buffer.concat(parts,size)};
      };
      void collect().then(resolve,reject);
    });
    req.on("error",reject);
    req.end();
  });
}

function toText(html:string){
  const excluded=new Set(["script","style","noscript","template","svg","iframe","object","head","math"]);
  const block=new Set(["article","section","main","div","header","footer","li","h1","h2","h3","h4","p","pre","tr","br"]);
  const root=parse(html,{scriptingEnabled:false});
  // Limit memory without recursing through an adversarially deep document.
  const marks:string[]=[],nodes:DefaultTreeAdapterTypes.Node[]=[root];
  while(nodes.length){
    const node=nodes.pop()!;
    if("tagName" in node){
      if(excluded.has(node.tagName)||node.attrs.some(a=>a.name==="hidden"||(a.name==="aria-hidden"&&a.value==="true")))continue;
      if(block.has(node.tagName))marks.push("\n");
    }
    if("value" in node&&node.nodeName==="#text")marks.push(node.value);
    if("childNodes" in node)for(let i=node.childNodes.length-1;i>=0;i--)nodes.push(node.childNodes[i]!);
  }
  return marks.join("");
}

export async function assertPublicPageDestination(url:URL,resolve?:ResolverFn){
  const lookup=resolve??(name=>new Resolver({timeout:2_000,tries:1}).resolve4(name));
  const addresses=await lookup(url.hostname);
  if(!addresses.length||addresses.some(address=>isIP(address)!==4||special.check(address,"ipv4")))
    throw Error("PUBLIC_PAGE_DESTINATION_UNAVAILABLE");
  return addresses[0]!;
}


// The standard Browserbase plan does not require a provider navigation policy.
// Its policy-free lane receives only an inert document built from a pinned,
// public response. No URL-bearing attributes, CSS, active scripts, frames,
// forms or browser network destinations survive this transformation.
export function publicBrowserSnapshot(html:string):string{
  const root=parse(html,{scriptingEnabled:false});
  const drop=new Set(["script","style","noscript","template","svg","math","iframe","object","embed","link","meta","base"]);
  const tags=new Set(["title","article","section","main","div","header","footer","nav","ul","ol","li","h1","h2","h3","h4","h5","h6","p","pre","table","thead","tbody","tr","th","td","blockquote","strong","em","span","a","code","details","summary"]);
  const escape=(value:string)=>value.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  const parts:string[]=["<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; base-uri 'none'; form-action 'none'\"></head><body>"];
  type Entry={node:DefaultTreeAdapterTypes.Node}|{close:string};
  const stack:Entry[]=[{node:root}];
  while(stack.length){
    const entry=stack.pop()!;
    if("close" in entry){parts.push(entry.close);continue;}
    const node=entry.node;
    if("tagName" in node){
      if(drop.has(node.tagName)||node.attrs.some(a=>a.name==="hidden"||(a.name==="aria-hidden"&&a.value==="true")))continue;
      if(node.tagName==="input"){
        if(node.attrs.some(a=>a.name==="type"&&a.value.toLowerCase()==="password"))parts.push('<input type="password" disabled>');
        continue;
      }
      if(node.tagName==="br"||node.tagName==="hr"){parts.push("<"+node.tagName+">");continue;}
      if(tags.has(node.tagName)){
        parts.push("<"+node.tagName+">");
        stack.push({close:"</"+node.tagName+">"});
      }
    }
    if("value" in node&&node.nodeName==="#text")parts.push(escape(node.value));
    if("childNodes" in node)for(let i=node.childNodes.length-1;i>=0;i--)stack.push({node:node.childNodes[i]!});
  }
  parts.push("</body></html>");
  return parts.join("");
}

export async function readPublicBrowserSnapshot(raw:string,deps:{resolve?:ResolverFn;request?:RequestPage}={}){
  const url=publicPageTarget(raw);
  if(!url)throw Error("PUBLIC_PAGE_TARGET_UNSUPPORTED");
  const address=await assertPublicPageDestination(url,deps.resolve);
  const page=await (deps.request??fetchPinned)(url,address);
  if(page.mediaType!=="text/html"||page.body.byteLength>responseLimit)throw Error("PUBLIC_PAGE_RESPONSE_UNAVAILABLE");
  const html=new TextDecoder("utf-8",{fatal:true}).decode(page.body);
  return publicBrowserSnapshot(html);
}

export async function readPublicPage(raw:string,deps:{
  resolve?:ResolverFn;request?:RequestPage;
}={}){
  const url=publicPageTarget(raw);
  if(!url)throw Error("PUBLIC_PAGE_TARGET_UNSUPPORTED");
  const address=await assertPublicPageDestination(url,deps.resolve);
  const page=await (deps.request??fetchPinned)(url,address);
  if(page.body.byteLength>responseLimit||!mediaTypes.has(page.mediaType))throw Error("PUBLIC_PAGE_RESPONSE_UNAVAILABLE");
  const decoded=new TextDecoder("utf-8",{fatal:true}).decode(page.body);
  const full=(page.mediaType==="text/html"?toText(decoded):decoded).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,"").trim();
  if(!full)throw Error("PUBLIC_PAGE_NO_USABLE_TEXT");
  let evidence="",size=0;
  for(const char of full){
    const bytes=Buffer.byteLength(JSON.stringify(char))-2;
    if(size+bytes>evidenceLimit)break;
    evidence+=char;size+=bytes;
  }
  return {url:url.href,mediaType:page.mediaType,excerpt:evidence,
    coverage:evidence.length===full.length?"EXTRACTED_TEXT":"EXCERPT_ONLY"} as const;
}
