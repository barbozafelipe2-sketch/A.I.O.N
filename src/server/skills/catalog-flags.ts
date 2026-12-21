/** Explicit opt-outs override the default manual local capabilities.
 * The chat brain's automatic skill invocation has its own opt-in. */
export function nativeSkillRouteEnabled(method:string,privateRoute=false,env:Record<string,string|undefined>=process.env){
  const enabled=env.AION_NATIVE_SKILLS_ENABLED;
  return enabled==="1"||(enabled===undefined&&(!privateRoute||env.APP_ENV==="production")&&(method==="GET"||method==="POST"));
}
export function nativeSkillCommandEnabled(skillId:string,env:Record<string,string|undefined>=process.env){
  // The sensitive scanner must not become reachable through the generic route.
  return nativeSkillRouteEnabled("POST",["guardiao-de-segredo","prompt-injection-defense"].includes(skillId),env);
}
