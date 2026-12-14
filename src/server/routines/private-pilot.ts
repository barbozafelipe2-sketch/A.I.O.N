// Netlify SITE_ID and SITE_NAME are read-only runtime values. The known
// production project is never eligible. No runtime path uses incoming headers
// or request data to decide whether this private fixture pilot is available.
const productionSite="476bef64-ade5-4da5-869f-9dfc4089f155";
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const privateDatabase=/^aion_f04_pilot_[a-z0-9]{6,24}$/;
type Environment=Readonly<Record<string,string|undefined>>;
type PilotBinding={
  query:(sql:string)=>Promise<{rows:Array<{db:string;pilot_site:string|null}>}>;
};

export async function privateRoutinePilotReady(pool:PilotBinding,ownerGoogleSub:string|null|undefined,
  env:Environment=process.env){
  const site=env.SITE_ID;
  const expectedDatabase=env.AION_F04_PILOT_DATABASE_NAME;
  if(env.APP_ENV!=="staging" || env.AION_AUTH_DB_ENABLED!=="1" ||
    env.AION_F04_PRIVATE_PILOT_ENABLED!=="1" ||
    env.AION_ROUTINE_SWEEP_ENABLED!=="1" || env.AION_ROUTINE_WORKER_ENABLED!=="1" ||
    !ownerGoogleSub?.trim() || !site || !uuid.test(site) || !env.SITE_NAME ||
    site===productionSite || env.SITE_NAME==="aion-agent" || site!==env.AION_F04_PILOT_SITE_ID ||
    !expectedDatabase || !privateDatabase.test(expectedDatabase))return false;
  try{
    // The marker is set on the disposable database only; a copied Functions
    // environment pointing at a normal database cannot activate this pilot.
    // ALTER DATABASE RESET does not clear the GUC on a pooled connection.
    // Require the live database-wide grant as well as the session value.
    const {rows:[binding]}=await pool.query(`SELECT current_database() AS db,
      current_setting('aion.f04_pilot_site', true) AS pilot_site
      FROM pg_catalog.pg_db_role_setting s
      JOIN pg_catalog.pg_database d ON d.oid=s.setdatabase
      WHERE d.datname=current_database() AND s.setrole=0
        AND ('aion.f04_pilot_site=' || current_setting('aion.f04_pilot_site', true))=ANY(s.setconfig)`);
    return binding?.db===expectedDatabase&&binding.pilot_site===site;
  }catch{return false;}
}
