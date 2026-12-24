import {Resolver} from "node:dns/promises";
import {request as httpsRequest} from "node:https";
import {BlockList,isIP} from "node:net";
import {parse,type DefaultTreeAdapterTypes} from "parse5";
import {publicPageTarget} from "../../../shared/contracts/public-page.js";
import {inspectObservedLinks,type ObservedLink} from "./observed-navigation.js";

const responseLimit=1024*1024;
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
        if(res.statusCode===401||res.statusCode===403||res.statusCode===429){
          res.destroy();throw Error("PUBLIC_PAGE_ACCESS_RESTRICTED");
        }
        if(res.statusCode&&res.statusCode>=300&&res.statusCode<400){
          res.destroy();throw Error("PUBLIC_PAGE_REDIRECT_REQUIRED");
        }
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

function toText(html:string,current?:URL,links?:ObservedLink[]){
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
      if(current&&links&&links.length<48&&node.tagName==="a"){
        const href=node.attrs.find(a=>a.name==="href")?.value;
        if(href&&href.length<=2048){
          const descendants:DefaultTreeAdapterTypes.Node[]=[...node.childNodes].reverse();
          let label="",examined=0;
          while(descendants.length&&label.length<100&&examined++<80){
            const item=descendants.pop()!;
            if("tagName" in item&&(excluded.has(item.tagName)||item.attrs.some(a=>a.name==="hidden"||(a.name==="aria-hidden"&&a.value==="true"))))continue;
            if("value" in item&&item.nodeName==="#text")label+=item.value;
            if("childNodes" in item)for(let i=item.childNodes.length-1;i>=0;i--)descendants.push(item.childNodes[i]!);
          }
          try{links.push({url:new URL(href,current).href,label:label.slice(0,100)});}catch{/* malformed href */}
        }
      }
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


export async function readPublicPage(raw:string,deps:{
  resolve?:ResolverFn;request?:RequestPage;query?:string;collectLinks?:boolean;
}={}){
  const url=publicPageTarget(raw);
  if(!url)throw Error("PUBLIC_PAGE_TARGET_UNSUPPORTED");
  const address=await assertPublicPageDestination(url,deps.resolve);
  const page=await (deps.request??fetchPinned)(url,address);
  if(page.body.byteLength>responseLimit||!mediaTypes.has(page.mediaType))throw Error("PUBLIC_PAGE_RESPONSE_UNAVAILABLE");
  const decoded=new TextDecoder("utf-8",{fatal:true}).decode(page.body);
  const observed:ObservedLink[]=[];
  const full=(page.mediaType==="text/html"?toText(decoded,deps.collectLinks?url:undefined,observed):decoded).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,"").trim();
  if(!full)throw Error("PUBLIC_PAGE_NO_USABLE_TEXT");
  // Pick a literal, contiguous relevant section rather than returning just
  // navigation menus. This is evidence selection, not model-generated text.
  const relevant=deps.query?researchExcerptWindow(full,deps.query):full;
  let evidence="",size=0;
  for(const char of relevant){
    const bytes=Buffer.byteLength(JSON.stringify(char))-2;
    if(size+bytes>evidenceLimit)break;
    evidence+=char;size+=bytes;
  }
  return {url:url.href,mediaType:page.mediaType,excerpt:evidence,
    coverage:evidence===full?"EXTRACTED_TEXT":"EXCERPT_ONLY",
    ...(deps.collectLinks&&page.mediaType==="text/html"?{observedLinks:inspectObservedLinks(observed,url).filter(link=>link.url.length<=400).slice(0,6)}:{})} as const;
}

function researchExcerptWindow(full:string,query:string){
  if(full.length<=2500)return full;
  const fold=(v:string)=>v.normalize("NFKD").replace(/\p{M}/gu,"").toLowerCase();
  const stop=new Set(["where","what","which","near","please","about","that","this","with","onde","quais","qual","perto","sobre","como","para","donde","cerca"]);
  const terms=[...new Set((fold(query).match(/[\p{L}\p{N}]+/gu)??[]).filter(w=>w.length>=4&&!stop.has(w)))].slice(0,18);
  if(!terms.length)return full;
  let best=0,bestStart=0;
  for(let start=0;start<full.length;start+=1100){
    const window=fold(full.slice(start,start+2200));
    const score=terms.reduce((sum,t)=>sum+(window.includes(t)?1:0),0);
    if(score>best){best=score;bestStart=start;}
  }
  return best?full.slice(bestStart,bestStart+2500):full;
}
