import type {Wake} from "./outbox.js";

/** Documented Async Workloads router REST transport. No SDK installation
 * or extension provisioning is performed by this module. */
export function makeNetlifyWakeSender(config:{origin:string;apiKey:string;enabled:boolean},request:typeof fetch=fetch){
  const origin=new URL(config.origin);
  if(origin.protocol!=="https:"||origin.username||origin.password||origin.origin!==config.origin.replace(/\/$/,""))throw Error("AWL_ORIGIN_INVALID");
  const url=new URL("/.netlify/functions/async-workloads-router",origin);
  const eventName="aion.chat.wake.v1";url.searchParams.set("events",eventName);
  return async(wake:Wake)=>{
    if(!config.enabled||!config.apiKey)return {accepted:false};
    const res=await request(url,{method:"POST",redirect:"error",signal:AbortSignal.timeout(5000),
      headers:{"content-type":"application/json",authorization:"Bearer "+config.apiKey},
      body:JSON.stringify({eventName,data:wake})});
    if(!res.ok)return {accepted:false};
    // A 2xx is transport acceptance only. The DB event remains the source of truth.
    return {accepted:true};
  };
}

/** Official SDK exposes acknowledgement separately from HTTP status. */
export function makeSdkWakeSender(client:{send(eventName:string,options:{data:Wake}):Promise<{sendStatus:string}>}){
  return async(wake:Wake)=>({accepted:(await client.send("aion.chat.wake.v1",{data:wake})).sendStatus==="succeeded"});
}
