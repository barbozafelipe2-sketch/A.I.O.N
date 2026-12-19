import { TextDecoder } from "node:util";
import { Buffer } from "node:buffer";
import { parentPort, workerData } from "node:worker_threads";
import { createRequire } from "node:module";
import { unpack, inspectPackage, safeName, ensure } from "./archive.mjs";

const require = createRequire(import.meta.url);
const max = 4 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8",{fatal:true});
const xml = s=>String(s).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const prefix="http://schemas.openxmlformats.org/";
const ns=prefix+"officeDocument/2006/relationships";
function sheet(zip,rows){
  const relations=(target,type)=>'<Relationships xmlns="'+prefix+'package/2006/relationships"><Relationship Id="rId1" Type="'+ns+'/'+type+'" Target="'+target+'"/></Relationships>';
  zip.file("[Content_Types].xml",'<Types xmlns="'+prefix+'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
  zip.file("_rels/.rels",relations("xl/workbook.xml","officeDocument"));
  zip.file("xl/_rels/workbook.xml.rels",relations("worksheets/sheet1.xml","worksheet"));
  const schema=prefix+"spreadsheetml/2006/main";
  zip.file("xl/workbook.xml",'<workbook xmlns="'+schema+'" xmlns:r="'+ns+'"><sheets><sheet name="AION" sheetId="1" r:id="rId1"/></sheets></workbook>');
  const data=rows.map((row,i)=>{
    ensure(Array.isArray(row)&&row.length>0&&row.length<=26);
    return '<row r="'+(i+1)+'">'+row.map((v,j)=>{
      const addr=String.fromCharCode(65+j)+(i+1);
      ensure(typeof v==="string"||Number.isFinite(v)||typeof v==="boolean");
      if(typeof v==="string"){
        ensure(v.length<=32767);
        return '<c r="'+addr+'" t="inlineStr"><is><t xml:space="preserve">'+xml(v)+'</t></is></c>';
      }
      return '<c r="'+addr+'" t="'+(typeof v==="boolean"?"b":"n")+'"><v>'+Number(v)+'</v></c>';
    }).join("")+'</row>';
  }).join("");
  zip.file("xl/worksheets/sheet1.xml",'<worksheet xmlns="'+schema+'"><sheetData>'+data+'</sheetData></worksheet>');
}
async function generate(kind,value){
  if(kind==="zip"||kind==="xlsx"){
    const Zip=require("jszip"),zip=new Zip();
    ensure(Array.isArray(value)&&value.length && value.length<=(kind==="zip"?64:10000));
    if(kind==="xlsx")sheet(zip,value);
    else {
      const occupied=new Set();
      for(const item of value){
        ensure(item && typeof item.name==="string" && typeof item.text==="string");
        const name=item.name.normalize("NFC"), key=name.toLowerCase();
        safeName(name);
        ensure(!name.includes("/") && /\.(?:txt|md|json)$/i.test(name) && !occupied.has(key));
        occupied.add(key);
        zip.file(name,item.text);
      }
    }
    return zip.generateAsync({type:"nodebuffer",compression:"DEFLATE"});
  }
  ensure(Array.isArray(value)&&value.length>0&&value.length<=256&&value.every(s=>typeof s==="string"&&s.trim()));
  if(kind==="pdf"){
    const PDF=require("pdfkit"),doc=new PDF({size:"A4",margin:54});
    const chunks=[];
    const done=new Promise((ok,bad)=>{
      doc.on("data",b=>chunks.push(b));doc.on("error",bad);doc.on("end",()=>ok(Buffer.concat(chunks)));
    });
    for(const paragraph of value){
      ensure(!/[^\x20-\x7e\xa0-\xff\r\n]/.test(paragraph));
      doc.fontSize(11).text(paragraph,{lineGap:3}).moveDown();
    }
    doc.end();return done;
  }
  if(kind==="docx"){
    const {Document,Paragraph,TextRun,Packer}=require("docx");
    const children=value.map(text=>new Paragraph({children:text.split(/\r\n|\r|\n/).map((line,index)=>
      new TextRun(index===0?{text:line}:{text:line,break:1}))}));
    return Packer.toBuffer(new Document({sections:[{children}]}));
  }
  ensure(kind==="pptx"&&value.length<=80);
  const Presentation=require("pptxgenjs"),deck=new Presentation();
  deck.layout="LAYOUT_WIDE";
  for(const paragraph of value){
    ensure(paragraph.length<=800);
    deck.addSlide().addText(paragraph,{x:0.8,y:0.6,w:11.6,h:6.2,fontSize:22,fit:"shrink"});
  }
  return Buffer.from(await deck.write({outputType:"nodebuffer",compression:true}));
}
async function pdf(bytes){
  const {getDocument}=await import("pdfjs-dist/legacy/build/pdf.mjs");
  const job=getDocument({standardFontDataUrl:require.resolve("pdfjs-dist/package.json").replace(/package\.json$/,"standard_fonts/"),data:Uint8Array.from(bytes),isEvalSupported:false,useSystemFonts:false,
    disableFontFace:true,useWasm:false,stopAtErrors:true,maxImageSize:8000000});
  try{
    const doc=await job.promise;
    ensure(doc.numPages<=200 && !await doc.getJSActions() && !await doc.getAttachments());
    let text="";
    for(let n=1;n<=doc.numPages;n++){
      const page=await doc.getPage(n);
      ensure(!await page.getJSActions());
      for(const item of (await page.getTextContent()).items){
        if("str" in item)text+=item.str+(item.hasEOL?"\n":" ");
        ensure(text.length<=500000);
      }
      text+="\n";page.cleanup();
    }
    return {kind:"pdf",text};
  }finally{await job.destroy();}
}
async function inspect(bytes,expected){
  ensure(bytes.length&&bytes.length<=max);
  if(bytes.subarray(0,5).toString()==="%PDF-"){
    ensure(bytes.subarray(-1024).includes("%%EOF"));
    return pdf(bytes);
  }
  if(bytes.length>=4&&bytes.readUInt32LE(0)===0x04034b50){
    const entries=await unpack(bytes);
    const result=inspectPackage(entries);
    if(result.kind==="docx"){
      const mammoth=require("mammoth");
      const parsed=await mammoth.extractRawText({buffer:bytes},{externalFileAccess:false});
      ensure(!parsed.messages.length);
      result.text=parsed.value;
    }
    return result;
  }
  const text=utf8.decode(bytes);
  ensure(!text.includes("\0"));
  if(expected==="json"){JSON.parse(text);return {kind:"json",text};}
  ensure(expected==="csv" && text.length>0);
  // Quoted, multiline fields and doubled quotes. Never evaluate formulas.
  let width=0,count=0,rows=0;
  const token=/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/y;
  while(token.lastIndex<text.length){
    const match=token.exec(text);
    ensure(match && match[0].length);
    const cell=match[1]??match[2];
    ensure(++count<=64 && cell.length<=65536 && (!/^\s*[=+@-]/.test(cell)||/^-\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(cell)));
    if(match[3]==="," && token.lastIndex===text.length)count++;
    if(match[3]!==","||token.lastIndex===text.length){width ||= count;ensure(count<=64 && width===count && ++rows<=10001);count=0;}
  }
  ensure(!count);
  return {kind:"csv",text};
}

try{
  const {kind,value,bytes}=workerData;
  const data=bytes?Buffer.from(bytes):await generate(kind,value);
  const result=await inspect(data,kind);
  ensure(result.kind===kind && result.text.length<=500000);
  if(!bytes){
    const norm=s=>s.normalize("NFC").replace(/\s+/g,"");
    if(["pdf","docx","pptx"].includes(kind))ensure(norm(result.text)===norm(value.join("")));
    if(kind==="xlsx"){
      const rows=JSON.parse(result.text);
      ensure(rows.length===value.length&&rows.every(([,cells],i)=>cells.length===value[i].length &&
        cells.every(([,type,v],j)=>v===String(type==="b"?Number(value[i][j]):value[i][j]))));
    }
    if(kind==="zip"){
      const parts=await unpack(data);
      ensure(parts.size===value.length&&value.every(x=>parts.get(x.name.normalize("NFC"))?.equals(Buffer.from(x.text))));
    }
  }
  parentPort.postMessage({...result,bytes:bytes?undefined:data});
}catch{parentPort.postMessage({error:true});}
