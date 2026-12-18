import {libraryEnabled} from "../artifacts/flags.js";

export function chatMissionRoutingEnabled(){
  const env=process.env;
  return env.AION_CHAT_COGNITIVE_MISSIONS_ENABLED==="1"&&
    env.AION_SHARED_CORE_DISPATCH_ENABLED==="1"&&
    env.AION_ROUTINE_SWEEP_ENABLED==="1"&&env.AION_HOSTED_CHAT_RECOVERY_ENABLED==="1";
}

export function chatMissionArtifactsEnabled(){
  return process.env.AION_MISSION_TOOLS_ENABLED==="1"&&libraryEnabled();
}

/** Only suppress new legacy admission when the same chat can be offered
 * the contextual document route. This does not reinterpret saved tasks. */
export function contextualDocumentAdmissionEnabled(session:{expiresAt:number}|undefined,now=Date.now()){
  return !!session&&session.expiresAt>now&&process.env.AION_COGNITIVE_MISSIONS_ENABLED==="1"&&
    chatMissionRoutingEnabled()&&chatMissionArtifactsEnabled();
}
