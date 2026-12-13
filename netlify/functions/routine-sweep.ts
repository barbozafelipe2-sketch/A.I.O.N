import {advanceHistoryMission} from "../../src/server/missions/history.js";
import {runVigia} from "../../src/server/routines/vigia.js";
import type {Config} from "@netlify/functions";
import {getRuntime} from "../../src/server/http/runtime.js";
import {sweepDue} from "../../src/server/routines/scheduler.js";

export default async function routineSweep(){
  if(process.env.AION_ROUTINE_SWEEP_ENABLED!=="1") return;
  const {authPool,config}=getRuntime();
  if(!authPool || !config.ownerGoogleSub) throw Error("ROUTINE_STORAGE_UNAVAILABLE");
  const counts=await sweepDue(authPool,config.ownerGoogleSub);
  if(process.env.AION_ROUTINE_WORKER_ENABLED==="1") await runVigia(authPool,config.ownerGoogleSub);
  if(process.env.AION_HISTORY_MISSIONS_ENABLED==="1"){
    for(let i=0;i<5;i++) if(!await advanceHistoryMission(authPool,config.ownerGoogleSub)) break;
  }
  if(counts.failed) throw Error("ROUTINE_SWEEP_PARTIAL_"+counts.failed);
}
export const config:Config={schedule:"*/15 * * * *"};
