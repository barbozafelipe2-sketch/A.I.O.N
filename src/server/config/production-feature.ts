/** Availability defaults for completed product features, not authority to perform a paid or external effect. Explicit opt-outs and invalid values fail closed. */
export function productionFeature(env:Record<string,string|undefined>,key:string){
  const value=env[key];
  return value==="1"||(value===undefined&&env.APP_ENV==="production");
}
