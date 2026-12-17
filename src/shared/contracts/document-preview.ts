import {maxChatReferenceBytes} from "./chat-text-sources.js";

export const documentOutputBytes=512*1024;
export function previewKind(mime?:string|null){
  switch(mime){
    case "application/pdf":return "pdf";
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":return "docx";
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":return "xlsx";
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation":return "pptx";
    default:return null;
  }
}

// Preserve every code point and byte, including line endings, across manual selections.
export function documentSections(text:string){
  const encoder=new TextEncoder();
  const length=encoder.encode(text).length;
  if(!text.trim()||text.includes(String.fromCharCode(0))||length>documentOutputBytes)
    throw Error("DOCUMENT_TEXT_INVALID");
  const sections:string[]=[];
  let start=0,end=0,bytes=0;
  for(const point of text){
    const n=point.codePointAt(0)!;
    const size=n<128?1:n<2048?2:n<65536?3:4;
    if(bytes+size>maxChatReferenceBytes){
      sections.push(text.slice(start,end));
      start=end;bytes=0;
    }
    end+=point.length;
    bytes+=size;
  }
  sections.push(text.slice(start));
  return sections;
}
