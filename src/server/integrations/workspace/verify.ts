import type {OAuthService} from "./oauth.js";

// Docs and Sheets use drive.file. A list verifies their grant only, never editing.
const files="https://www.googleapis.com/drive/v3/files?pageSize=1&fields=kind";
const targets:Record<OAuthService,readonly [string,string]>={
  drive:[files,"kind"],docs:[files,"kind"],sheets:[files,"kind"],
  gmail:["https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=messagesTotal","messagesTotal"],
  calendar:["https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1&fields=kind","kind"],
  contacts:["https://people.googleapis.com/v1/people/me/connections?personFields=names&pageSize=1&fields=totalItems","totalItems"],
};
export async function verifyWorkspaceRead(service:OAuthService,token:string){
  const [url,field]=targets[service];
  const r=await fetch(url,{method:"GET",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(7000),
    headers:{authorization:"Bearer "+token}});
  if(!r.ok)throw Error(r.status===401?"RECONNECT":"READ_UNCONFIRMED");
  const data=await r.json();
  if(!data||typeof data!=="object"||Array.isArray(data)||"error" in data)throw Error("READ_UNCONFIRMED");
  const value=(data as Record<string,unknown>)[field];
  if(field==="kind"?value!==(service==="calendar"?"calendar#calendarList":"drive#fileList"):
    !(typeof value==="number"&&Number.isSafeInteger(value)&&value>=0))throw Error("READ_UNCONFIRMED");
  return {service,read:true,checkedAt:new Date().toISOString()};
}
