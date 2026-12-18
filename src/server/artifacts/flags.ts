export function exportEnabled(){
  return process.env.AION_F07_ARTIFACTS_ENABLED==="1"&&process.env.AION_F07_CHAT_EXPORT_ENABLED==="1"&&
    process.env.AION_ROUTINE_SWEEP_ENABLED==="1"&&Number(process.versions.node.split(".")[0])>=24&&
    process.env.SITE_NAME!=="aion-f04-pilot"&&process.env.AION_F04_PRIVATE_PILOT_ENABLED===undefined&&
    process.env.AION_F04_PILOT_SITE_ID===undefined&&process.env.AION_F04_PILOT_DATABASE_NAME===undefined;
}

// The dedicated deterministic production lane does not require general automation.
export function productionQueueEnabled(){
  return process.env.AION_F07_ARTIFACTS_ENABLED==="1"&&process.env.AION_F07_PRODUCTION_QUEUE_ENABLED==="1"&&
    Number(process.versions.node.split(".")[0])>=24&&
    process.env.SITE_NAME!=="aion-f04-pilot"&&process.env.AION_F04_PRIVATE_PILOT_ENABLED===undefined&&
    process.env.AION_F04_PILOT_SITE_ID===undefined&&process.env.AION_F04_PILOT_DATABASE_NAME===undefined;
}

export function libraryEnabled(){
  return process.env.AION_F07_ARTIFACTS_ENABLED==="1"&&Number(process.versions.node.split(".")[0])>=24&&
    process.env.SITE_NAME!=="aion-f04-pilot"&&process.env.AION_F04_PRIVATE_PILOT_ENABLED===undefined&&
    process.env.AION_F04_PILOT_SITE_ID===undefined&&process.env.AION_F04_PILOT_DATABASE_NAME===undefined;
}

/** Catalog access does not allow generating, uploading, exporting or dispatching an artifact. */
export function libraryReadEnabled(env:Record<string,string|undefined>=process.env,nodeVersion=process.versions.node){
  const enabled=env.AION_F07_ARTIFACTS_ENABLED;
  return (enabled===undefined||enabled==="1")&&Number(nodeVersion.split(".")[0])>=24&&
    env.SITE_NAME!=="aion-f04-pilot"&&env.AION_F04_PRIVATE_PILOT_ENABLED===undefined&&
    env.AION_F04_PILOT_SITE_ID===undefined&&env.AION_F04_PILOT_DATABASE_NAME===undefined;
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
