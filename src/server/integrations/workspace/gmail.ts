import {z} from "zod";
import {callGoogle,boundedText,rfc3339ToCanonical,type GoogleApiRequest,type GoogleApiTransport} from "./google-api.js";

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

export async function listGmailMessages(transport:GoogleApiTransport,input:{query?:string;maxResults?:number;pageToken?:string}={}){
  return callGoogle(transport,buildListMessagesRequest(input),projectGmailList);
}
export async function getGmailMessage(transport:GoogleApiTransport,messageId:string){
  return callGoogle(transport,buildGetMessageRequest(messageId),projectGmailMessage);
}
