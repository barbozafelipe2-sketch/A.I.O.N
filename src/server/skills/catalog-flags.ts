/** Catalog reads are session-scoped; approval and execution retain opt-in. */
export function nativeSkillRouteEnabled(method:string,privateRoute=false,env:Record<string,string|undefined>=process.env){
  const enabled=env.AION_NATIVE_SKILLS_ENABLED;
  return enabled==="1"||(enabled===undefined&&method==="GET"&&!privateRoute);
}
