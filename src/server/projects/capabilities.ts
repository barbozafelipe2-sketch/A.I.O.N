type Env = Record<string,string|undefined>;
type Surface = "history"|"memory"|"context";
const switches:Record<Surface,string> = {
  history:"AION_PROJECT_HISTORY_ENABLED",
  memory:"AION_PROJECT_MEMORY_ENABLED",
  context:"AION_PROJECT_CONTEXT_ENABLED",
};
/** Signed-in, owner-scoped project surfaces are available without an opt-in.
 * A configured value other than "1" always suppresses that surface. This does
 * not authorize chat execution, automatic recall, or a provider call. */
function available(value:string|undefined){
  return value===undefined||value==="1";
}
export function projectsEnabled(env:Env=process.env){
  return available(env.AION_PROJECTS_ENABLED);
}
export function projectSurfaceEnabled(surface:Surface,env:Env=process.env){
  return projectsEnabled(env)&&available(env[switches[surface]]);
}
