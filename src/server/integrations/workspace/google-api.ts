import {z} from "zod";

// Shared transport contract for the Google service integrations (Gmail,
// Calendar, Contacts). Follows the Fase 05 search pattern: pure request
// builders and bounded response projections around an injected transport;
// OAuth tokens stay behind the existing oauthCredentials foundation and are
// never handled, logged or returned by this layer. No network code lives
// here — a hosted composition wires a real transport later.

export type GoogleApiRequest={
  service:"gmail"|"calendar"|"contacts";
  method:"GET"|"POST";
  path:string;
  query?:Record<string,string>;
  body?:unknown;
};
export type GoogleApiTransport={
  request(input:GoogleApiRequest):Promise<{status:number;body:unknown}>;
};

export class GoogleApiError extends Error{
  constructor(readonly code:"PERMISSION_DENIED"|"NOT_FOUND"|"RATE_LIMIT"|"UNAVAILABLE"|"INVALID_RESPONSE",
    readonly service:GoogleApiRequest["service"]){super(code);}
}

export function mapGoogleStatus(service:GoogleApiRequest["service"],status:number):never{
  if(status===401||status===403)throw new GoogleApiError("PERMISSION_DENIED",service);
  if(status===404)throw new GoogleApiError("NOT_FOUND",service);
  if(status===429)throw new GoogleApiError("RATE_LIMIT",service);
  if(status>=500)throw new GoogleApiError("UNAVAILABLE",service);
  throw new GoogleApiError("INVALID_RESPONSE",service);
}

export async function callGoogle<T>(transport:GoogleApiTransport,request:GoogleApiRequest,project:(body:unknown)=>T):Promise<T>{
  const response=await transport.request(request);
  if(response.status<200||response.status>=300)mapGoogleStatus(request.service,response.status);
  try{return project(response.body);}
  catch{throw new GoogleApiError("INVALID_RESPONSE",request.service);}
}

export const boundedText=(max:number)=>z.string().transform(s=>s.replace(/[\u0000-\u001f\u007f]/g," ").slice(0,max));
export const canonicalInstant=z.string().refine(value=>{
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))return false;
  const epoch=Date.parse(value);
  return Number.isFinite(epoch)&&new Date(epoch).toISOString()===value;
},"Expected a canonical UTC instant");
export const rfc3339ToCanonical=(value:string):string|null=>{
  const epoch=Date.parse(value);
  return Number.isFinite(epoch)?new Date(epoch).toISOString():null;
};
