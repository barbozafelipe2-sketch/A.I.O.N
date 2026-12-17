import { TextDecoder } from "node:util";
import { Buffer } from "node:buffer";
import { crc32 } from "node:zlib";
import { SaxesParser } from "saxes";
import yauzl from "yauzl";

const limit = 16 * 1024 * 1024;
const decode = bytes => new TextDecoder("utf-8", {fatal:true}).decode(bytes);
export function ensure(value) {
  if (!value) throw Error("UNSUPPORTED_OR_UNSAFE_FILE");
}
export function safeName(name) {
  ensure(name.length <= 200 && !/[\\:%]/.test(name) && [...name].every(c=>c.charCodeAt(0)>=32 && c.charCodeAt(0)!==127) &&
    name.replace(/\/$/,"").split("/").every(p=>p && !p.startsWith(".") && !/[. ]$/.test(p)));
}

// No extraction to disk. Stop inflation when the actual aggregate size exceeds
// the budget, even if directory metadata understated the sizes.
export function unpack(bytes) {
  return new Promise((resolve,reject)=>{
    yauzl.fromBuffer(bytes,{lazyEntries:true,strictFileNames:true,validateEntrySizes:true},(error,zip)=>{
      if(error) return reject(error);
      const files=new Map(), seen=new Set();
      let total=0, count=0;
      const fail=e=>{zip.close();reject(e);};
      zip.on("error",fail);
      zip.on("end",()=>resolve(files));
      zip.on("entry",async e=>{
        try {
          const name=e.fileName;
          // OPC packages require this exact root relationship part. It is
          // still subject to package XML validation; no other dot entry is allowed.
          if(name!=="_rels/.rels")safeName(name);
          const key=name.normalize("NFC").toLowerCase();
          ensure(++count<=256 && !seen.has(key) && !(e.generalPurposeBitFlag&1) &&
            [0,8].includes(e.compressionMethod) && ((e.externalFileAttributes>>>16)&0xf000)!==0xa000 &&
            e.uncompressedSize<=limit-total && e.uncompressedSize<=Math.max(65536,e.compressedSize*100));
          seen.add(key);
          if(name.endsWith("/")) {ensure(!e.uncompressedSize);zip.readEntry();return;}
          const stream=await new Promise((ok,bad)=>zip.openReadStream(e,(err,value)=>err?bad(err):ok(value)));
          const chunks=[];
          for await(const chunk of stream){
            total+=chunk.length;
            ensure(total<=limit);
            chunks.push(chunk);
          }
          const body=Buffer.concat(chunks);
          ensure(body.length===e.uncompressedSize && crc32(body)===e.crc32 &&
            !(body[0]===80 && body[1]===75));
          files.set(name,body);
          zip.readEntry();
        } catch(err){fail(err);}
      });
      zip.readEntry();
    });
  });
}

function parseXml(bytes,collect) {
  const parser=new SaxesParser({xmlns:true});
  let depth=0,nodes=0;
  parser.on("doctype",()=>ensure(false));
  parser.on("opentag",tag=>{
    ensure(++depth<=80 && ++nodes<=150000 && !/^(?:f|formula|oleObject|altChunk|externalReference|instrText)$/i.test(tag.local));
    if(tag.local==="Relationship"){
      const path=tag.attributes.Target?.value ?? "";
      ensure((!tag.attributes.TargetMode || tag.attributes.TargetMode.value==="Internal") && !/[:\\%]/.test(path) && !path.startsWith("//"));
    }
    collect?.("open",tag);
  });
  parser.on("text",s=>collect?.("text",s));
  parser.on("cdata",s=>collect?.("text",s));
  parser.on("closetag",tag=>{depth--;collect?.("close",tag);});
  parser.write(decode(bytes)).close();
}

export function inspectPackage(files) {
  ensure(files.size);
  const parts=[["docx","word/document.xml"],["xlsx","xl/workbook.xml"],["pptx","ppt/presentation.xml"]]
    .filter(([,path])=>files.has(path));
  if(!parts.length){
    const names=[];
    for(const [path,bytes] of files){
      ensure(/\.(txt|md|json)$/i.test(path));
      const text=decode(bytes);
      ensure(!text.includes("\0"));
      if(/\.json$/i.test(path))JSON.parse(text);
      names.push(path);
    }
    return {kind:"zip",text:names.join("\n")};
  }
  ensure(parts.length===1 && files.has("[Content_Types].xml") && files.has("_rels/.rels"));
  const [kind,part]=parts[0];
  const types=decode(files.get("[Content_Types].xml"));
  const family={docx:"wordprocessingml.document",xlsx:"spreadsheetml.sheet",pptx:"presentationml.presentation"}[kind];
  ensure(types.includes(part) && types.includes(family+".main+xml") && !/macroEnabled|vbaProject/i.test(types));
  const paragraphs=[],strings=[],sheets=[];
  let chars=0;
  for(const [path,body] of [...files].sort(([a],[b])=>a.localeCompare(b,"en",{numeric:true}))){
    ensure(!/\/embeddings\/|\/activeX\/|externalLinks|vbaProject/i.test(path));
    if(!/\.(xml|rels)$/i.test(path)){
      ensure(/\.(png|jpe?g)$/i.test(path));continue;
    }
    const shared=path==="xl/sharedStrings.xml", sheet=/^xl\/worksheets\/sheet\d+\.xml$/.test(path);
    const slide=/^ppt\/slides\/slide\d+\.xml$/.test(path);
    let text="",capture=false,type="",row=[],cell="",column="";
    parseXml(body,(event,data)=>{
      if(!(shared||sheet||slide))return;
      if(event==="text"){
        if(capture){chars+=data.length;ensure(chars<=500000);text+=data;}
        return;
      }
      const name=data.local;
      if(event==="open"){
        if(name==="c"){cell="";type=data.attributes.t?.value;column=data.attributes.r?.value;}
        if(name==="t"||name==="v")capture=true;
        return;
      }
      if(name==="t"||name==="v"){capture=false;if(sheet){cell+=text;text="";}}
      if(shared && name==="si"){strings.push(text);text="";}
      if(slide && name==="p"){paragraphs.push(text);text="";}
      if(sheet && name==="c"){row.push([column,type,cell]);ensure(row.length<=256);}
      if(sheet && name==="row"){sheets.push([path,row]);row=[];ensure(sheets.length<=10000);}
    });
  }
  if(kind==="xlsx"){
    ensure(sheets.length);
    let length=0;
    for(const [,row] of sheets)for(const cell of row){
      if(cell[1]==="s"){ensure(/^\d+$/.test(cell[2]) && strings[Number(cell[2])]!==undefined);cell[2]=strings[Number(cell[2])];}
      length+=cell[2].length;ensure(length<=500000);
    }
  }
  if(kind==="pptx")ensure(paragraphs.length);
  return {kind,text:kind==="xlsx"?JSON.stringify(sheets):paragraphs.join("\n")};
}
