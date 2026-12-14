/** Separate rollout switch; enabling projects alone is not authorization to run a project chat. */
export function projectChatEnabled(env:Record<string,string|undefined>=process.env){
  return env.AION_PROJECTS_ENABLED==="1"&&env.AION_PROJECT_CHAT_EXECUTION_ENABLED==="1";
}
