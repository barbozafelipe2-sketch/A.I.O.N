import {projectsEnabled} from "../projects/capabilities.js";
/** Separate rollout switch; enabling projects alone is not authorization to run a project chat. */
export function projectChatEnabled(env:Record<string,string|undefined>=process.env){
  return projectsEnabled(env)&&env.AION_PROJECT_CHAT_EXECUTION_ENABLED==="1";
}
