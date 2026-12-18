import {logEvent} from "../observability/log.js";

type Phase="claim"|"model_step"|"settle_and_project";
const eventIdPattern=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Record only an already validated outbox ID, a fixed phase and elapsed time.
 * Observability must never alter outcome, recovery, or retry behavior. */
export async function timeChatPhase<T>(eventId:string,phase:Phase,work:()=>Promise<T>):Promise<T>{
  const started=performance.now();
  let outcome="FAILED";
  try{
    const result=await work();
    outcome=result===null?"NO_CLAIM":"RETURNED";
    return result;
  }finally{
    if(eventIdPattern.test(eventId))try{
      logEvent({requestId:eventId,event:"chat.worker."+phase,outcome,durationMs:Math.round(performance.now()-started)});
    }catch{/* Cannot let logging mask the result or trigger recovery. */}
  }
}
