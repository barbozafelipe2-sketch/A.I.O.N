import {createHash} from "node:crypto";
import {z} from "zod";
import {callGoogle,mapGoogleStatus,boundedText,rfc3339ToCanonical,type GoogleApiRequest,type GoogleApiTransport} from "./google-api.js";

// Gmail (Fase 05). Read-shaped builders + projections only: message bodies
// are never projected (headers + snippet only), labels are allowlisted, and
// every string is control-stripped and bounded before it can reach chat,
// memory or an export.

const id=z.string().min(1).max(128);
const label=z.enum(["INBOX","SENT","DRAFT","TRASH","SPAM","UNREAD","IMPORTANT","STARRED",
  "CATEGORY_PERSONAL","CATEGORY_SOCIAL","CATEGORY_PROMOTIONS","CATEGORY_UPDATES","CATEGORY_FORUMS"]);

export function buildListMessagesRequest(input:{query?:string;maxResults?:number;pageToken?:string}={}):GoogleApiRequest{
  const query:Record<string,string>={maxResults:String(Math.min(Math.max(input.maxResults??20,1),100))};
  if(input.query)query.q=input.query.slice(0,256);
  if(input.pageToken)query.pageToken=input.pageToken;
  return {service:"gmail",method:"GET",path:"gmail/v1/users/me/messages",query};
}
export function buildGetMessageRequest(messageId:string):GoogleApiRequest{
  return {service:"gmail",method:"GET",path:`gmail/v1/users/me/messages/${encodeURIComponent(id.parse(messageId))}`,
    query:{format:"metadata"}};
}

const header=z.object({name:z.string(),value:z.string()}).passthrough();
const messageSchema=z.object({
  id:id,threadId:id,
  labelIds:z.array(z.string()).max(64).optional(),
  snippet:boundedText(512).optional(),
  internalDate:z.string().regex(/^\d{1,20}$/).optional(),
  payload:z.object({headers:z.array(header).max(200).optional()}).passthrough().optional(),
}).passthrough();
const listSchema=z.object({
  messages:z.array(z.object({id:id,threadId:id}).passthrough()).max(100).optional(),
  nextPageToken:z.string().max(512).optional(),
}).passthrough();

export type GmailMessageSummary={
  id:string;threadId:string;labels:string[];from:string|null;subject:string|null;
  receivedAt:string|null;snippet:string;
};
export function projectGmailMessage(body:unknown):GmailMessageSummary{
  const m=messageSchema.parse(body);
  const headers=new Map((m.payload?.headers??[]).map(h=>[h.name.toLowerCase(),h.value]));
  const clean=(value:string|undefined,max:number)=>value===undefined?null:
    value.replace(/[\u0000-\u001f\u007f]/g," ").slice(0,max);
  return {
    id:m.id,threadId:m.threadId,
    labels:(m.labelIds??[]).filter(l=>label.safeParse(l).success),
    from:clean(headers.get("from"),320),subject:clean(headers.get("subject"),998),
    receivedAt:m.internalDate?rfc3339ToCanonical(new Date(Number(m.internalDate)).toISOString()):null,
    snippet:m.snippet??"",
  };
}
export function projectGmailList(body:unknown):{messages:{id:string;threadId:string}[];nextPageToken:string|null}{
  const list=listSchema.parse(body);
  return {messages:list.messages??[],nextPageToken:list.nextPageToken??null};
}

// --- Send (AION-004) -------------------------------------------------------
// Sending is the first Gmail write. The builder is pure: header fields are
// control-stripped by schema (any CR/LF or NUL in an address or the subject
// is rejected, never sanitized into a different header), the body is bounded
// plain text, and the RFC 822 message is base64url-encoded exactly as the
// API expects. Dispatch stays an effect behind the caller's journal/approval
// flow; the returned receipt carries the provider message id plus a SHA-256
// of the exact provider response, so a caller can verify the write later
// without trusting this layer's projection.
const headerValue=z.string().trim().min(1).max(998).refine(s=>!/[\u0000-\u001f\u007f]/.test(s));
const address=z.string().email().max(320);
const sendMessage=z.object({
  to:z.union([address,z.array(address).min(1).max(50)]),
  cc:z.array(address).max(50).optional(),
  subject:headerValue,
  text:z.string().min(1).max(100000).refine(s=>!s.includes(String.fromCharCode(0))),
}).strict();
export type GmailSendInput=z.infer<typeof sendMessage>;
export const encodeSubject=(subject:string)=>/^[\x20-\x7e]*$/.test(subject)?subject:
  "=?UTF-8?B?"+Buffer.from(subject,"utf8").toString("base64")+"?=";
export function buildSendMessageRequest(raw:unknown):GoogleApiRequest{
  const data=sendMessage.parse(raw);
  const to=Array.isArray(data.to)?data.to.join(", "):data.to;
  const lines=["To: "+to];
  if(data.cc?.length)lines.push("Cc: "+data.cc.join(", "));
  lines.push("Subject: "+encodeSubject(data.subject),"MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8","",""+data.text.replace(/\r\n|\r|\n/g,"\r\n"));
  const rawEncoded=Buffer.from(lines.join("\r\n"),"utf8").toString("base64url");
  return {service:"gmail",method:"POST",path:"gmail/v1/users/me/messages/send",body:{raw:rawEncoded}};
}
export type GmailSendReceipt=GmailMessageSummary&{responseHash:string};
export async function sendGmailMessage(transport:GoogleApiTransport,raw:unknown):Promise<GmailSendReceipt>{
  const request=buildSendMessageRequest(raw);
  const response=await transport.request(request);
  if(response.status<200||response.status>=300)mapGoogleStatus(request.service,response.status);
  let summary:GmailMessageSummary;
  try{summary=projectGmailMessage(response.body);}
  catch{mapGoogleStatus(request.service,response.status);}
  return {...summary!,responseHash:createHash("sha256").update(JSON.stringify(response.body),"utf8").digest("hex")};
}

export async function listGmailMessages(transport:GoogleApiTransport,input:{query?:string;maxResults?:number;pageToken?:string}={}){
  return callGoogle(transport,buildListMessagesRequest(input),projectGmailList);
}
export async function getGmailMessage(transport:GoogleApiTransport,messageId:string){
  return callGoogle(transport,buildGetMessageRequest(messageId),projectGmailMessage);
}
