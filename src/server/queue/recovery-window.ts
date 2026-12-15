import type {AuthPool} from "../auth/identity.js";
export function queueFailure(error:unknown){
  const code=typeof error==="object"&&error!==null&&"code" in error?error.code:null;
  if(code==="57014")return "SQL_DEADLINE";
  if(code==="55P03"||code==="40P01"||code==="40001")return "SQL_CONTENTION";
  if(typeof code==="string"&&/^(08[A-Z0-9]{3}|57P0[123])$/.test(code))return "SQL_UNAVAILABLE";
  return error instanceof Error&&error.message==="RECOVERY_WINDOW_ELAPSED"?"WINDOW_ELAPSED":"QUEUE_OPERATION_FAILED";
}
export function recoveryWindow(){
  const deadline=performance.now()+8_000;
  const hasTime=()=>performance.now()<deadline;
  async function query<T>(pool:AuthPool,sql:string,params:unknown[]){
    if(!hasTime())throw Error("RECOVERY_WINDOW_ELAPSED");
    const db=await pool.connect();
    try{
      await db.query("BEGIN");
      const remaining=Math.floor(deadline-performance.now());
      if(remaining<1)throw Error("RECOVERY_WINDOW_ELAPSED");
      await db.query("SELECT set_config('statement_timeout',$1,true),set_config('lock_timeout',$1,true)",[remaining+"ms"]);
      if(!hasTime())throw Error("RECOVERY_WINDOW_ELAPSED");
      const result=await db.query<T>(sql,params);
      await db.query("COMMIT");
      return result;
    }catch(error){await db.query("ROLLBACK").catch(()=>undefined);throw error;}finally{db.release();}
  }
  return {hasTime,query};
}
