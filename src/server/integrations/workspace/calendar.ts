import {createHash} from "node:crypto";
import {z} from "zod";
import {callGoogle,mapGoogleStatus,boundedText,canonicalInstant,rfc3339ToCanonical,type GoogleApiRequest,type GoogleApiTransport} from "./google-api.js";

// Google Calendar (Fase 05). Builders + projections: event text is bounded,
// attendees are reduced to a count (no address book leakage into chat), and
// creation is a builder only — dispatching it stays an effect behind the
// caller's journal/approval flow, like every other Fase 05 write.

const calendarId=z.string().min(1).max(256);

export function buildListEventsRequest(input:{calendarId?:string;timeMin:string;timeMax:string;maxResults?:number;pageToken?:string}):GoogleApiRequest{
  canonicalInstant.parse(input.timeMin);canonicalInstant.parse(input.timeMax);
  const query:Record<string,string>={timeMin:input.timeMin,timeMax:input.timeMax,singleEvents:"true",
    orderBy:"startTime",maxResults:String(Math.min(Math.max(input.maxResults??50,1),250))};
  if(input.pageToken)query.pageToken=input.pageToken;
  return {service:"calendar",method:"GET",
    path:`calendar/v3/calendars/${encodeURIComponent(calendarId.parse(input.calendarId??"primary"))}/events`,query};
}

const dateTimePoint=z.object({dateTime:z.string().optional(),date:z.string().regex(/^\d{4}-\d\d-\d\d$/).optional()}).passthrough();
const eventSchema=z.object({
  id:z.string().min(1).max(256),
  status:z.enum(["confirmed","tentative","cancelled"]).optional(),
  summary:boundedText(998).optional(),
  start:dateTimePoint,end:dateTimePoint,
  attendees:z.array(z.unknown()).max(1000).optional(),
  organizer:z.object({self:z.boolean().optional()}).passthrough().optional(),
}).passthrough();
const listSchema=z.object({items:z.array(eventSchema).max(250).optional(),nextPageToken:z.string().max(512).optional()}).passthrough();

export type CalendarEventSummary={
  id:string;status:string;summary:string;start:string|null;end:string|null;
  allDay:boolean;attendeeCount:number;organizerSelf:boolean;
};
const point=(p:z.infer<typeof dateTimePoint>):{value:string|null;allDay:boolean}=>p.dateTime?
  {value:rfc3339ToCanonical(p.dateTime),allDay:false}:{value:p.date??null,allDay:true};
export function projectCalendarEvent(body:unknown):CalendarEventSummary{
  const e=eventSchema.parse(body);
  const start=point(e.start),end=point(e.end);
  return {id:e.id,status:e.status??"confirmed",summary:e.summary??"",start:start.value,end:end.value,
    allDay:start.allDay,attendeeCount:e.attendees?.length??0,organizerSelf:e.organizer?.self??false};
}
export function projectCalendarList(body:unknown):{events:CalendarEventSummary[];nextPageToken:string|null}{
  const list=listSchema.parse(body);
  return {events:(list.items??[]).map(item=>projectCalendarEvent(item)),nextPageToken:list.nextPageToken??null};
}

const createEvent=z.object({
  calendarId:calendarId.optional(),
  summary:z.string().trim().min(1).max(998),
  description:z.string().max(8192).optional(),
  start:canonicalInstant,end:canonicalInstant,
  attendees:z.array(z.string().email().max(320)).max(200).optional(),
}).strict();
export function buildCreateEventRequest(raw:unknown):GoogleApiRequest{
  const data=createEvent.parse(raw);
  if(Date.parse(data.end)<=Date.parse(data.start))throw new Error("INVALID_EVENT_WINDOW");
  return {service:"calendar",method:"POST",
    path:`calendar/v3/calendars/${encodeURIComponent(data.calendarId??"primary")}/events`,
    body:{summary:data.summary,...(data.description?{description:data.description}:{}),
      start:{dateTime:data.start},end:{dateTime:data.end},
      ...(data.attendees?{attendees:data.attendees.map(email=>({email}))}:{})}};
}

// --- Create dispatch (AION-004) --------------------------------------------
// buildCreateEventRequest above was builder-only. This is the dispatching
// half: same transport contract as the reads, and the receipt carries the
// provider event id plus a SHA-256 of the exact provider response so the
// caller's journal can verify the write without trusting the projection.
export type CalendarCreateReceipt=CalendarEventSummary&{responseHash:string};
export async function createCalendarEvent(transport:GoogleApiTransport,raw:unknown):Promise<CalendarCreateReceipt>{
  const request=buildCreateEventRequest(raw);
  const response=await transport.request(request);
  if(response.status<200||response.status>=300)mapGoogleStatus(request.service,response.status);
  let summary:CalendarEventSummary;
  try{summary=projectCalendarEvent(response.body);}
  catch{mapGoogleStatus(request.service,response.status);}
  return {...summary!,responseHash:createHash("sha256").update(JSON.stringify(response.body),"utf8").digest("hex")};
}

export async function listCalendarEvents(transport:GoogleApiTransport,input:{calendarId?:string;timeMin:string;timeMax:string;maxResults?:number;pageToken?:string}){
  return callGoogle(transport,buildListEventsRequest(input),projectCalendarList);
}
