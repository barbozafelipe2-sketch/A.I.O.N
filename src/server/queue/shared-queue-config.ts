import {productionFeature} from "../config/production-feature.js";
import {nativeChatTransportReady} from "./native-chat-transport.js";

type Env=Record<string,string|undefined>;

/** Default to the shared core only for an already configured production native
 * worker with cognitive missions enabled. Explicit opt-outs stay effective;
 * legacy AWL deployments and isolated test sites retain their existing policy.
 * This is availability, not permission to dispatch a provider effect. */
export function sharedCoreDispatchEnabled(appEnv:string,env:Env){
  if(appEnv!=="production"||env.SITE_NAME==="aion-f04-pilot"||
    env.AION_F04_PRIVATE_PILOT_ENABLED!==undefined||env.AION_F04_PILOT_SITE_ID!==undefined||
    env.AION_F04_PILOT_DATABASE_NAME!==undefined)return false;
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
  return sharedCoreDispatchEnabled(appEnv,env)&&nativeChatTransportReady(env);
}
