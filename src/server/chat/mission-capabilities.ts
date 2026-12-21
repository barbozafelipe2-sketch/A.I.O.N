import {productionFeature} from "../config/production-feature.js";
import {libraryEnabled} from "../artifacts/flags.js";
import {missionSweepEnabled,sharedCoreDispatchEnabled} from "../queue/shared-queue-config.js";
import {hostedRecoveryEnabled} from "../queue/native-chat-transport.js";

export function chatMissionRoutingEnabled(){
  const env=process.env;
  return productionFeature(env,"AION_CHAT_COGNITIVE_MISSIONS_ENABLED")&&
    sharedCoreDispatchEnabled(env.APP_ENV??"",env)&&
    missionSweepEnabled(env.APP_ENV??"",env)&&hostedRecoveryEnabled(env);
}

export function chatMissionArtifactsEnabled(){
  return productionFeature(process.env,"AION_MISSION_TOOLS_ENABLED")&&libraryEnabled();
}

/** Only suppress new legacy admission when the same chat can be offered
 * the contextual document route. This does not reinterpret saved tasks. */
export function contextualDocumentAdmissionEnabled(session:{expiresAt:number}|undefined,now=Date.now()){
  return !!session&&session.expiresAt>now&&productionFeature(process.env,"AION_COGNITIVE_MISSIONS_ENABLED")&&
    chatMissionRoutingEnabled()&&chatMissionArtifactsEnabled();
}
