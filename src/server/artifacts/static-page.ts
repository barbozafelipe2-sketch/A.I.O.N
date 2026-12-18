import {z} from "zod";

// Model output supplies text fields only. This template owns every tag,
// attribute and style. It never runs scripts or requests remote resources.
// Reject nonprinting ASCII controls while preserving tab, line feed and carriage return.
// eslint-disable-next-line no-control-regex
const field=(max:number)=>z.string().trim().min(1).max(max).refine(s=>!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(s));
const page=z.object({title:field(160),intro:field(1600),sections:z.array(z.object({
  heading:field(160),paragraphs:z.array(field(2800)).min(1).max(8),
}).strict()).min(1).max(12)}).strict();
const limit=256_000;
const entity:Record<string,string>={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"};
const decoded=Object.fromEntries(Object.entries(entity).map(([s,e])=>[e,s]));
const escape=(s:string)=>s.replace(/[&<>"']/g,c=>entity[c]!);
const decode=(s:string)=>s.replace(/&(?:amp|lt|gt|quot|#39);/g,e=>decoded[e]!);
const head=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>:root{color-scheme:light dark;font:100%/1.65 system-ui}body{margin:0}main{max-width:48rem;margin:auto;padding:clamp(1.5rem,6vw,5rem) 1.5rem}h1,h2{line-height:1.2;text-wrap:balance}h1{font-size:clamp(2.25rem,7vw,4rem);margin:0 0 1rem}section{margin-top:2.5rem;padding-top:1rem;border-top:1px solid currentColor}p{white-space:pre-wrap;overflow-wrap:anywhere}</style><title>`;
const body="</title></head><body><main><header><h1>";
const tail="</main></body></html>";
export function buildStaticPage(value:unknown){
  const data=page.parse(value);
  const html=head+escape(data.title)+body+escape(data.title)+"</h1><p>"+escape(data.intro)+"</p></header>"+
    data.sections.map(s=>"<section><h2>"+escape(s.heading)+"</h2>"+s.paragraphs.map(p=>"<p>"+escape(p)+"</p>").join("")+"</section>").join("")+tail;
  const bytes=Buffer.from(html,"utf8");
  if(bytes.byteLength>limit)throw Error("HTML_SIZE_LIMIT");
  return bytes;
}
export function verifyStaticPage(bytes:Uint8Array){
  if(bytes.byteLength>limit)throw Error("HTML_SIZE_LIMIT");
  const html=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
  if(!html.startsWith(head)||!html.endsWith(tail))throw Error("INVALID_HTML_ARTIFACT");
  const read=(prefix:string,suffix:string)=>{
    if(!remaining.startsWith(prefix))throw Error("INVALID_HTML_ARTIFACT");
    remaining=remaining.slice(prefix.length);
    const end=remaining.indexOf(suffix);
    if(end===-1)throw Error("INVALID_HTML_ARTIFACT");
    const raw=remaining.slice(0,end);
    if(raw.includes("<"))throw Error("INVALID_HTML_ARTIFACT");
    remaining=remaining.slice(end+suffix.length);
    return decode(raw);
  };
  let remaining=html.slice(head.length,-tail.length);
  const title=read("",body);
  const heading=read("","</h1>");
  const intro=read("<p>","</p></header>");
  const sections:{heading:string;paragraphs:string[]}[]=[];
  while(remaining.startsWith("<section>")&&sections.length<12){
    const heading=read("<section><h2>","</h2>");
    const paragraphs:string[]=[];
    while(remaining.startsWith("<p>")&&paragraphs.length<8)paragraphs.push(read("<p>","</p>"));
    read("","</section>");
    sections.push({heading,paragraphs});
  }
  if(remaining||title!==heading||!buildStaticPage({title,intro,sections}).equals(bytes))throw Error("INVALID_HTML_ARTIFACT");
  return [title,intro,...sections.flatMap(s=>[s.heading,...s.paragraphs])].join("\n\n");
}
