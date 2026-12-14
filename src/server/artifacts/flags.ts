export function exportEnabled(){
  return process.env.AION_F07_ARTIFACTS_ENABLED==="1"&&process.env.AION_F07_CHAT_EXPORT_ENABLED==="1"&&
    process.env.AION_ROUTINE_SWEEP_ENABLED==="1"&&Number(process.versions.node.split(".")[0])>=24&&
    process.env.SITE_NAME!=="aion-f04-pilot"&&process.env.AION_F04_PRIVATE_PILOT_ENABLED===undefined&&
    process.env.AION_F04_PILOT_SITE_ID===undefined&&process.env.AION_F04_PILOT_DATABASE_NAME===undefined;
}

export function productionQueueEnabled(){
  return process.env.AION_F07_ARTIFACTS_ENABLED==="1"&&process.env.AION_F07_PRODUCTION_QUEUE_ENABLED==="1"&&
    process.env.AION_ROUTINE_SWEEP_ENABLED==="1"&&Number(process.versions.node.split(".")[0])>=24&&
    process.env.SITE_NAME!=="aion-f04-pilot"&&process.env.AION_F04_PRIVATE_PILOT_ENABLED===undefined&&
    process.env.AION_F04_PILOT_SITE_ID===undefined&&process.env.AION_F04_PILOT_DATABASE_NAME===undefined;
}

export function libraryEnabled(){
  return process.env.AION_F07_ARTIFACTS_ENABLED==="1"&&Number(process.versions.node.split(".")[0])>=24&&
    process.env.SITE_NAME!=="aion-f04-pilot"&&process.env.AION_F04_PRIVATE_PILOT_ENABLED===undefined&&
    process.env.AION_F04_PILOT_SITE_ID===undefined&&process.env.AION_F04_PILOT_DATABASE_NAME===undefined;
}
