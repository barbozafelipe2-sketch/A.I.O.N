import {productionFeature} from "../config/production-feature.js";

export function artifactFeatureEnabled(env:Record<string,string|undefined>=process.env,nodeVersion=process.versions.node){
  return productionFeature(env,"AION_F07_ARTIFACTS_ENABLED")&&libraryReadEnabled(env,nodeVersion);
}

export function exportEnabled(env:Record<string,string|undefined>=process.env,nodeVersion=process.versions.node){
  return artifactFeatureEnabled(env,nodeVersion)&&productionFeature(env,"AION_F07_CHAT_EXPORT_ENABLED");
}

// The dedicated deterministic production lane does not require general automation.
export function productionQueueEnabled(env:Record<string,string|undefined>=process.env,nodeVersion=process.versions.node){
  return artifactFeatureEnabled(env,nodeVersion)&&productionFeature(env,"AION_F07_PRODUCTION_QUEUE_ENABLED");
}

export function libraryEnabled(){
  return artifactFeatureEnabled();
}

/** Catalog access does not allow generating, uploading, exporting or dispatching an artifact. */
export function libraryReadEnabled(env:Record<string,string|undefined>=process.env,nodeVersion=process.versions.node){
  const enabled=env.AION_F07_ARTIFACTS_ENABLED;
  // Keep the genuinely isolated pilot project isolated, but don't treat
  // leftover pilot variables on the ordinary production site as a gate.
  const isolated=env.SITE_NAME==="aion-f04-pilot"||
    (!!env.SITE_ID&&env.SITE_ID===env.AION_F04_PILOT_SITE_ID)||
    (env.SITE_NAME?.toLowerCase()!=="aion-agent"&&[env.AION_F04_PRIVATE_PILOT_ENABLED,env.AION_F04_PILOT_SITE_ID,env.AION_F04_PILOT_DATABASE_NAME].some(v=>v!==undefined));
  return (enabled===undefined||enabled==="1")&&Number(nodeVersion.split(".")[0])>=24&&!isolated;
}

export function artifactLibraryReadRoute(method:string,path:string){
  return method==="GET"&&(path==="/api/v1/artifacts"||
    /^\/api\/v1\/artifacts\/[a-f0-9-]{36}(?:\/(?:download|text|preview))?$/i.test(path));
}

/** The default only admits an explicit request to render JSON/CSV from
 * supplied values. It never accepts uploads, office documents or paid jobs. */
export function manualArtifactRoute(method:string,path:string){
  return method==="POST"&&path==="/api/v1/artifacts";
}
export function localStructuredArtifact(input:{source:string;kind:string}){
  return input.source==="generate"&&(input.kind==="json"||input.kind==="csv");
}
