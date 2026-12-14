import {asyncWorkloadFn,type AsyncWorkloadEvent,type AsyncWorkloadConfig} from "@netlify/async-workloads";
import {handleHostedEvent} from "../../src/server/queue/hosted-queue.js";
export default asyncWorkloadFn(async(event:AsyncWorkloadEvent)=>{
  try{await handleHostedEvent(event.eventName,event.eventData);}
  catch{throw new Error("AION_WORKLOAD_FAILED");}
});
export const asyncWorkloadConfig:AsyncWorkloadConfig={events:["aion.chat.wake.v1","aion.chat.recover.v1","aion.mission.tool.v1"],maxRetries:3};
