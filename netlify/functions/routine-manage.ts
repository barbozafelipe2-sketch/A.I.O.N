import {privateRoutinePilotReady} from "../../src/server/routines/private-pilot.js";
import type {Config} from "@netlify/functions";
import {z} from "zod";
import {hasRecentReauth,verifyCsrfToken} from "../../src/server/auth/session.js";
import {fail,newRequestId,ok,requireSession,safeHandler} from "../../src/server/http/handler.js";
import {manageRoutine,RoutineInputError} from "../../src/server/routines/manage.js";
import {routineLaneEnabled} from "../../src/server/queue/shared-queue-config.js";

export const routineAuthoringHandler=(localOptions:{localConditions?:true;localConditionActivation?:true;localCoalescing?:true;localCoalescingActivation?:true}={},evaluatePrivatePilot=false)=>safeHandler("/api/v1/routines",async req=>{
  const requestId=newRequestId();
  const deny=(status:number,code:string)=>fail(status,code,"Routine request rejected",status>=500,requestId);
  const match=/^\/api\/v1\/routines(?:\/([^/]+)(\/approve)?)?$/.exec(new URL(req.url).pathname);
  if(!match || (match[1] && !z.string().uuid().safeParse(match[1]).success)) return deny(404,"NOT_FOUND");
  const id=match[1]?.toLowerCase()??null;
  const action=match[2]?"approve":id?"edit":"create";
  const read=req.method==="GET" && action!=="approve";
  if(!read && req.method!==(action==="edit"?"PATCH":"POST")) return deny(405,"METHOD_NOT_ALLOWED");
  const auth=await requireSession(req,requestId);
  if("response" in auth) return auth.response;
  const {rt,session,principal}=auth.authed;
  if(!rt.authPool || !rt.config.sessionSecret) return deny(503,"DEPENDENCY_UNAVAILABLE");
  const options=evaluatePrivatePilot&&await privateRoutinePilotReady(rt.authPool,rt.config.ownerGoogleSub)
    ?{localConditions:true as const,localCoalescing:true as const,
     localConditionActivation:true as const,localCoalescingActivation:true as const}:localOptions;
  if(read){
    const {rows}=await rt.authPool.query(`SELECT r.id,r.name,r.version,r.enabled,r.next_due_at AS "nextDueAt",
      r.schedule_version AS "scheduleVersion",jsonb_strip_nulls(jsonb_build_object(
        'operation',r.spec->'operation','objective',r.spec->'objective','acceptanceCriteria',r.spec->'acceptanceCriteria','scope',r.spec->'scope',
        'latePolicy',r.spec->'latePolicy','maxLatenessSeconds',r.spec->'maxLatenessSeconds','maxCatchUp',r.spec->'maxCatchUp',
        'schedule',r.spec-ARRAY['operation','enabled','budgetMicrousd','objective','acceptanceCriteria','scope','latePolicy','maxLatenessSeconds','maxCatchUp']
      )) AS spec,v.id AS "revisionId",v.spec_hash AS "specHash",
      EXISTS(SELECT 1 FROM routine_versions old JOIN approvals grantrow ON grantrow.id=old.approval_ref
        AND grantrow.user_id=old.user_id AND grantrow.action='ROUTINE_ACTIVATE' AND grantrow.status='APPROVED'
        WHERE old.routine_id=r.id AND old.user_id=r.user_id) AS "hasGrants",
      a.status AS "approvalStatus" ,a.expires_at AS "expiresAt",a.expires_at<=clock_timestamp() AS expired
      FROM routines r JOIN routine_versions v ON v.user_id=r.user_id AND v.routine_id=r.id AND v.version_no=r.schedule_version
      LEFT JOIN approvals a ON a.user_id=r.user_id AND a.id=v.approval_ref
      WHERE r.user_id=$1 AND ($2::uuid IS NULL OR r.id=$2) AND r.project_id IS NULL AND r.budget_microusd=0
        AND ($3 OR r.spec->>'kind' IS DISTINCT FROM 'CONDITION')
        AND ($4 OR r.spec->>'latePolicy' IS DISTINCT FROM 'COALESCE')
      ORDER BY r.updated_at DESC,r.id LIMIT 100`,[principal.userId,id,options.localConditions===true,options.localCoalescing===true]);
    if(id && !rows.length) return deny(404,"NOT_FOUND");
    return ok(id?rows[0]:{items:rows,...(options.localConditions===true?{conditionAuthoringAvailable:true,
      ...(options.localConditionActivation===true?{conditionActivationAvailable:true}:{})}:{}),
      ...(options.localCoalescing===true?{coalescingAuthoringAvailable:true,
        ...(options.localCoalescingActivation===true?{coalescingActivationAvailable:true}:{})}:{}),workerEnabled:routineLaneEnabled(rt.config.appEnv,process.env)},requestId);
  }
  if(!verifyCsrfToken(rt.config.sessionSecret,session.id,req.headers.get("x-csrf-token"))) return deny(403,"CSRF_INVALID");
  if(action==="approve" && !hasRecentReauth(session,Date.now())) return deny(403,"REAUTH_REQUIRED");
  try{
    const result=await manageRoutine(rt.authPool,principal.userId,id,action,await req.json().catch(()=>null),options);
    return result?ok(result,requestId):deny(409,"ROUTINE_CONFLICT");
  }catch(e){
    if(e instanceof RoutineInputError) return deny(400,"INVALID_ROUTINE");
    throw e;
  }
});
// The hosted route stays off unless the staging site and database independently match.
export default routineAuthoringHandler({},true);
export const config:Config={path:["/api/v1/routines","/api/v1/routines/:id","/api/v1/routines/:id/approve"]};
