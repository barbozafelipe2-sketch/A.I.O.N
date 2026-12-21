import {productionFeature} from "../config/production-feature.js";
import {nativeChatTransportReady} from "./native-chat-transport.js";

type Env=Record<string,string|undefined>;

/** Default to the shared core only for an already configured production native
 * worker with cognitive missions enabled. Explicit opt-outs stay effective;
 * legacy AWL deployments and isolated test sites retain their existing policy.
 * This is availability, not permission to dispatch a provider effect. */
function ordinaryProduction(appEnv:string,env:Env){
  const knownProduction=env.SITE_NAME?.toLowerCase()==="aion-agent"||env.SITE_ID==="476bef64-ade5-4da5-869f-9dfc4089f155";
  const pilotSite=env.SITE_NAME==="aion-f04-pilot"||
    (!!env.SITE_ID&&env.SITE_ID===env.AION_F04_PILOT_SITE_ID)||
    (!knownProduction&&[env.AION_F04_PRIVATE_PILOT_ENABLED,env.AION_F04_PILOT_SITE_ID,env.AION_F04_PILOT_DATABASE_NAME].some(v=>v!==undefined));
  return appEnv==="production"&&!pilotSite;
}
export function sharedCoreDispatchEnabled(appEnv:string,env:Env){
  if(!ordinaryProduction(appEnv,env))return false;
  const explicit=env.AION_SHARED_CORE_DISPATCH_ENABLED;
  if(explicit!==undefined)return explicit==="1";
  return productionFeature(env,"AION_COGNITIVE_MISSIONS_ENABLED")&&
    (env.AION_ROUTINE_SWEEP_ENABLED===undefined||env.AION_ROUTINE_SWEEP_ENABLED==="1")&&
    nativeChatTransportReady(env);
}

/** The native recovery schedule can advance the shared mission queue even
 * without enabling general maintenance (backup, cleanup, push, etc.).
 * An explicit full sweep retains its previous behavior. */
export function missionSweepEnabled(appEnv:string,env:Env){
  if(env.AION_ROUTINE_SWEEP_ENABLED!==undefined)return env.AION_ROUTINE_SWEEP_ENABLED==="1";
  return ordinaryProduction(appEnv,env)&&nativeChatTransportReady(env);
}

// Completed zero-cost routine/history/objective lanes reuse the configured
// native mission sweep. General backup, deletion and operations maintenance
// still require their independent full-sweep configuration.
export function routineLaneEnabled(appEnv:string,env:Env){
  return missionSweepEnabled(appEnv,env)&&productionFeature(env,"AION_ROUTINE_WORKER_ENABLED");
}
export function historyLaneEnabled(appEnv:string,env:Env){
  return missionSweepEnabled(appEnv,env)&&productionFeature(env,"AION_HISTORY_MISSIONS_ENABLED");
}
export function objectiveLaneEnabled(appEnv:string,env:Env){
  return missionSweepEnabled(appEnv,env)&&productionFeature(env,"AION_OBJECTIVE_MISSIONS_ENABLED");
}
