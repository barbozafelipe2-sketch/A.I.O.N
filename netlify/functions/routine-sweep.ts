import {deliverDailyBriefing} from "../../src/server/operations/daily-briefing-delivery.js";
import {privateRoutinePilotReady} from "../../src/server/routines/private-pilot.js";
import type {Config} from "@netlify/functions";
import {getRuntime} from "../../src/server/http/runtime.js";
import {runLocalTick} from "../../src/server/routines/tick.js";
import {advanceChatAuditObjective} from "../../src/server/missions/chat-audit-executor.js";

export default async function routineSweep(){
  if(process.env.AION_ROUTINE_SWEEP_ENABLED!=="1") return;
  // An isolated pilot is never eligible for the ordinary scheduler, even
  // after disabling the pilot or losing the independent database binding.
  const pilotSite=process.env.SITE_NAME==="aion-f04-pilot" ||
    process.env.AION_F04_PRIVATE_PILOT_ENABLED!==undefined ||
    process.env.AION_F04_PILOT_SITE_ID!==undefined ||
    process.env.AION_F04_PILOT_DATABASE_NAME!==undefined;
  const rt=getRuntime();
  const {authPool,config}=rt;
  if(pilotSite){
    if(!authPool || !config.ownerGoogleSub ||
      !await privateRoutinePilotReady(authPool,config.ownerGoogleSub)) return;
    // Do not run non-pilot mission types in this disposable project.
    await runLocalTick(authPool,config.ownerGoogleSub,{
      routines:true,missions:false,localConditions:true,localCoalescing:true,
    });
    return;
  }
  if(!authPool || !config.ownerGoogleSub) throw Error("ROUTINE_STORAGE_UNAVAILABLE");
  await runLocalTick(authPool,config.ownerGoogleSub,{
    routines:process.env.AION_ROUTINE_WORKER_ENABLED==="1",
    missions:process.env.AION_HISTORY_MISSIONS_ENABLED==="1"
  });
  if(process.env.AION_DAILY_BRIEFING_ENABLED==="1"){
    await deliverDailyBriefing(authPool,config.ownerGoogleSub,Date.now());
  }
  if(process.env.AION_F07_CHAT_EXPORT_ENABLED==="1"){
    const {consumeChatExport}=await import("../../src/server/artifacts/chat-export.js");
    await consumeChatExport(authPool,config.ownerGoogleSub);
  }
  if(process.env.AION_OBJECTIVE_MISSIONS_ENABLED==="1"){
    await advanceChatAuditObjective(authPool,config.ownerGoogleSub);
  }
  if(process.env.AION_HOSTED_CHAT_RECOVERY_ENABLED==="1"){
    const {recoverHostedChat}=await import("../../src/server/queue/hosted-queue.js");
    if(await recoverHostedChat(rt)==="RECOVERY_PARTIAL")throw Error("HOSTED_CHAT_RECOVERY_PARTIAL");
  }
}
export const config:Config={schedule:"*/15 * * * *"};
