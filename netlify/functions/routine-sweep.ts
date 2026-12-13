import type {Config} from "@netlify/functions";
import {getRuntime} from "../../src/server/http/runtime.js";
import {runLocalTick} from "../../src/server/routines/tick.js";

export default async function routineSweep(){
  if(process.env.AION_ROUTINE_SWEEP_ENABLED!=="1") return;
  const {authPool,config}=getRuntime();
  if(!authPool || !config.ownerGoogleSub) throw Error("ROUTINE_STORAGE_UNAVAILABLE");
  await runLocalTick(authPool,config.ownerGoogleSub,{
    routines:process.env.AION_ROUTINE_WORKER_ENABLED==="1",
    missions:process.env.AION_HISTORY_MISSIONS_ENABLED==="1"
  });
}
export const config:Config={schedule:"*/15 * * * *"};
