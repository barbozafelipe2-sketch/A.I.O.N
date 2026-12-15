import {asyncWorkloadFn,type AsyncWorkloadEvent,type AsyncWorkloadConfig} from "@netlify/async-workloads";
import {handleHostedEvent} from "../../src/server/queue/hosted-queue.js";
export default asyncWorkloadFn(async(event:AsyncWorkloadEvent)=>{
  try{
    // Outcome is a server-defined status, never event data, IDs or user content.
    const outcome=await handleHostedEvent(event.eventName,event.eventData);
    console.info("aion.workload.outcome",outcome);
  }catch{
    console.warn("aion.workload.failed");
    throw new Error("AION_WORKLOAD_FAILED");
  }
});
export const asyncWorkloadConfig:AsyncWorkloadConfig={events:["aion.chat.wake.v1","aion.chat.recover.v1","aion.mission.tool.v1"],maxRetries:3};
