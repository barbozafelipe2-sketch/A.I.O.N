import {z} from "zod";
import {callGoogle,boundedText,type GoogleApiRequest,type GoogleApiTransport} from "./google-api.js";

// Google Contacts via People API (Fase 05). Projections keep only display
// name + bounded email/phone values; resource names stay opaque identifiers.

const personFields="names,emailAddresses,phoneNumbers";

export function buildListConnectionsRequest(input:{pageSize?:number;pageToken?:string}={}):GoogleApiRequest{
  const query:Record<string,string>={personFields,pageSize:String(Math.min(Math.max(input.pageSize??50,1),200)),
    sortOrder:"LAST_MODIFIED_ASCENDING"};
  if(input.pageToken)query.pageToken=input.pageToken;
  return {service:"contacts",method:"GET",path:"v1/people/me/connections",query};
}
export function buildGetPersonRequest(resourceName:string):GoogleApiRequest{
  const name=z.string().regex(/^people\/[A-Za-z0-9_-]{1,128}$/).parse(resourceName);
  return {service:"contacts",method:"GET",path:`v1/${name}`,query:{personFields}};
}

const personSchema=z.object({
  resourceName:z.string().min(1).max(160),
  names:z.array(z.object({displayName:boundedText(256).optional()}).passthrough()).max(8).optional(),
  emailAddresses:z.array(z.object({value:boundedText(320).optional()}).passthrough()).max(16).optional(),
  phoneNumbers:z.array(z.object({value:boundedText(64).optional()}).passthrough()).max(16).optional(),
}).passthrough();
const listSchema=z.object({
  connections:z.array(personSchema).max(200).optional(),
  nextPageToken:z.string().max(512).optional(),
}).passthrough();

export type ContactSummary={resourceName:string;displayName:string|null;emails:string[];phones:string[]};
export function projectPerson(body:unknown):ContactSummary{
  const p=personSchema.parse(body);
  const values=(list:{value?:string}[]|undefined)=>[...new Set((list??[]).map(e=>e.value).filter((v):v is string=>!!v))];
  return {resourceName:p.resourceName,displayName:p.names?.[0]?.displayName??null,
    emails:values(p.emailAddresses),phones:values(p.phoneNumbers)};
}
export function projectConnectionsList(body:unknown):{contacts:ContactSummary[];nextPageToken:string|null}{
  const list=listSchema.parse(body);
  return {contacts:(list.connections??[]).map(c=>projectPerson(c)),nextPageToken:list.nextPageToken??null};
}

export async function listContacts(transport:GoogleApiTransport,input:{pageSize?:number;pageToken?:string}={}){
  return callGoogle(transport,buildListConnectionsRequest(input),projectConnectionsList);
}
export async function getContact(transport:GoogleApiTransport,resourceName:string){
  return callGoogle(transport,buildGetPersonRequest(resourceName),projectPerson);
}
