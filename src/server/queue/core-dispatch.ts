import {chatReadySql} from "./plain-chat-lane.js";
import {queueFailure} from "./recovery-window.js";
import {missionToolsEnabled} from "../missions/mission-tool-runtime.js";
import {advanceCognitiveMission,cognitiveMissionEnabled,cognitiveMissionScope} from "../missions/cognitive-mission.js";
import {projectChatEnabled} from "../chat/project-execution.js";
import type {AuthPool} from "../auth/identity.js";
import {GOOGLE_ISSUER} from "../auth/oidc.js";
import {advanceHistoryMission} from "../missions/history.js";
import {advanceChatAuditObjective} from "../missions/chat-audit-executor.js";
import {internalObjectiveScopes} from "../missions/chat-audit-contract.js";
import {objectives} from "../missions/planner.js";
import {claimHistory,finishHistory} from "../routines/vigia.js";
import {missionSweepEnabled,routineLaneEnabled,historyLaneEnabled,objectiveLaneEnabled} from "./shared-queue-config.js";

type Env=Record<string,string|undefined>;
type Lane="CHAT"|"OBJECTIVE"|"HISTORY"|"ROUTINE"|"COGNITIVE_MISSION"|"MISSION_TOOL";
type WakeResult="EMPTY"|"PUBLISHED"|"REDELIVERY_POSSIBLE"|"DEFERRED"|"DISABLED";
type Candidate={id:string;lane:Lane};
// Preserve an uncertain delivery even if a different lane succeeds later.
function combineWake(a:WakeResult,b:WakeResult):WakeResult{
  const rank={EMPTY:0,DISABLED:1,DEFERRED:2,PUBLISHED:3,REDELIVERY_POSSIBLE:4};
  return rank[a]>=rank[b]?a:b;
}
const maxRounds=4;
const maxCandidates=16;

export {sharedCoreDispatchEnabled} from "./shared-queue-config.js";

/** A local advance can create a child after the candidate snapshot. Refresh
 * once only when the first turn reports no wake and real local progress. */
export async function dispatchCoreWakeWithFollowUp(
  run:()=>Promise<{advanced:number;failed:number;wake:WakeResult}>,
):Promise<WakeResult>{
  const first=await run();
  if(first.wake!=="EMPTY"||first.advanced<1||first.failed!==0)return first.wake;
  return (await run()).wake;
}

/** Pick from the authoritative task/outbox tables. This advisory queue
 * projection is not a claim: each exact-ID handler rechecks all of the
 * underlying approval, scope, lease and version conditions. */
export async function dispatchCoreTurn(input:{
  pool:AuthPool;ownerSub:string;env:Env;publishChat?:(id:string)=>Promise<WakeResult>;publishMissionTool?:(id:string)=>Promise<WakeResult>;
}) {
  const {pool,ownerSub,env,publishChat,publishMissionTool}=input;
  const appEnv=env.APP_ENV??"";
  const cognitive=missionSweepEnabled(appEnv,env)&&cognitiveMissionEnabled(env);
  const {rows}=await pool.query<Candidate>(`
    WITH eligible AS (
      SELECT t.id,t.priority,t.last_served_at,t.deadline_at,t.created_at,
        greatest(t.available_at,coalesce(t.eligible_wait_since,t.created_at),
                 coalesce(t.last_served_at,t.created_at)) AS waiting_since,
        CASE
          WHEN $3 AND t.kind='CHAT' AND t.status='QUEUED' AND t.lease_owner IS NULL
            AND (t.root_task_id IS NULL OR $11::boolean)
            AND (t.root_task_id IS NULL OR (t.parent_task_id=t.root_task_id AND EXISTS(
  SELECT 1 FROM tasks parent JOIN steps ms ON ms.user_id=parent.user_id AND ms.task_id=parent.id
  JOIN plan_versions pv ON pv.user_id=parent.user_id AND pv.task_id=parent.id AND pv.id=ms.plan_version_id AND pv.version_no=parent.active_plan_version
  WHERE parent.user_id=t.user_id AND parent.id=t.root_task_id AND parent.kind='MISSION'
    AND parent.project_id IS NOT DISTINCT FROM t.project_id
    AND parent.authorized_scope='{"objectiveExecutor":"COGNITIVE_MISSION_V1","effect":"NONE"}'::jsonb
    AND parent.status='QUEUED' AND parent.pause_requested_at IS NULL AND parent.cancel_requested_at IS NULL
    AND (parent.deadline_at IS NULL OR parent.deadline_at>statement_timestamp())
    AND ms.status='RUNNING' AND t.authorized_scope=jsonb_build_object('kind','COGNITIVE_MISSION_STEP_V1','missionId',parent.id::text,'stepId',ms.id::text)
    AND ms.input_ref::jsonb->>'childId'=t.id::text)))
            AND ${chatReadySql}
            AND EXISTS (SELECT 1 FROM outbox b WHERE b.user_id=t.user_id AND b.aggregate_id=t.id
                AND b.event_type IN ('CHAT_ACCEPTED','CHAT_WAKE') AND b.published_at IS NULL
                AND b.available_at<=statement_timestamp()
                AND (b.claimed_until IS NULL OR b.claimed_until<=statement_timestamp())
                AND t.version::text=CASE WHEN b.event_type='CHAT_ACCEPTED' THEN '1' ELSE b.payload->>'expectedVersion' END)
            THEN 'CHAT'
          WHEN $4 AND t.kind='MISSION' AND t.status='QUEUED' AND t.lease_owner IS NULL
            AND t.authorized_scope=ANY($7::jsonb[]) AND t.conversation_id IS NOT NULL
            THEN 'OBJECTIVE'
          WHEN $13 AND t.kind='MISSION' AND t.status='QUEUED' AND t.lease_owner IS NULL AND t.authorized_scope=$12::jsonb
            AND t.pause_requested_at IS NULL AND (t.deadline_at IS NULL OR t.deadline_at>statement_timestamp())
            AND EXISTS(SELECT 1 FROM plan_versions pv JOIN steps s ON s.user_id=pv.user_id AND s.task_id=pv.task_id AND s.plan_version_id=pv.id
              WHERE pv.user_id=t.user_id AND pv.task_id=t.id AND pv.version_no=t.active_plan_version AND s.kind='TOOL' AND s.status='WAITING' AND s.input_ref::jsonb ? 'prepared')
            THEN 'MISSION_TOOL'
          WHEN $11 AND t.kind='MISSION' AND t.status='QUEUED' AND t.lease_owner IS NULL
            AND t.authorized_scope=$12::jsonb AND t.conversation_id IS NOT NULL
            AND NOT EXISTS(SELECT 1 FROM tasks child WHERE child.user_id=t.user_id AND child.root_task_id=t.id
              AND child.status NOT IN ('COMPLETED','PARTIAL','BLOCKED','FAILED','CANCELLED')
              AND NOT (t.deadline_at IS NOT NULL AND t.deadline_at<=statement_timestamp()
                AND child.status='QUEUED' AND child.lease_owner IS NULL
                AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.user_id=child.user_id AND o.task_id=child.id)))
            THEN 'COGNITIVE_MISSION'
          WHEN $5 AND t.kind='MISSION' AND t.status IN ('QUEUED','RUNNING') AND t.lease_owner IS NULL
            AND t.objective=ANY($8::text[])
            AND EXISTS (SELECT 1 FROM routines r WHERE r.user_id=t.user_id AND r.project_id IS NULL
              AND r.budget_microusd=0 AND t.authorized_scope=jsonb_build_object('read',true,'routineId',r.id::text))
            THEN 'HISTORY'
          WHEN $6 AND t.kind='ROUTINE_OCCURRENCE' AND t.result_ref IS NULL AND
            (t.status='QUEUED' OR (t.status='RUNNING' AND t.lease_until<=statement_timestamp() AND t.lease_owner LIKE 'vigia:%'))
            AND EXISTS (SELECT 1 FROM occurrences o JOIN outbox b ON b.user_id=o.user_id
              AND b.event_key=o.occurrence_key AND b.aggregate_id=o.task_id
              WHERE o.user_id=t.user_id AND o.task_id=t.id AND o.status=t.status
                AND o.occurrence_kind IN ('SCHEDULED','MANUAL') AND o.scheduled_for<=statement_timestamp()
                AND b.event_type='ROUTINE_OCCURRENCE_QUEUED' AND b.published_at IS NULL AND b.available_at<=statement_timestamp())
            THEN 'ROUTINE'
        END AS lane
      FROM tasks t JOIN users u ON u.id=t.user_id JOIN system_controls c ON c.user_id=u.id AND c.dispatch_enabled
      WHERE u.status='ACTIVE' AND u.google_issuer=$1 AND u.google_sub=$2 AND (t.project_id IS NULL OR ($10::boolean
        AND EXISTS(SELECT 1 FROM projects p WHERE p.user_id=t.user_id AND p.id=t.project_id AND p.status='ACTIVE')
        AND (t.kind='MISSION' OR (t.kind='CHAT' AND (
          (t.root_task_id IS NULL AND t.authorized_scope=jsonb_build_object('kind','AION_PROJECT_CHAT_V1','projectId',t.project_id::text))
          OR ($11::boolean AND t.root_task_id IS NOT NULL)
        )))))
        AND t.cancel_requested_at IS NULL
        AND (t.pause_requested_at IS NULL OR (t.kind='MISSION' AND t.authorized_scope=$12::jsonb AND t.status='QUEUED'))
        AND t.available_at<=statement_timestamp()
        AND t.status IN ('QUEUED','RUNNING')
    ), ranked AS (
      SELECT *, row_number() OVER(PARTITION BY lane ORDER BY
        CASE WHEN waiting_since<=statement_timestamp()-interval '60 seconds' THEN 0 ELSE 1 END,
        CASE WHEN waiting_since<=statement_timestamp()-interval '60 seconds' THEN waiting_since END,
        CASE WHEN deadline_at<=statement_timestamp()+interval '5 seconds' THEN 0 ELSE 1 END,
        priority,deadline_at NULLS LAST,last_served_at NULLS FIRST,created_at,id) AS lane_rank
      FROM eligible WHERE lane IS NOT NULL
    )
    SELECT id,lane FROM ranked WHERE lane_rank<=4
    ORDER BY CASE WHEN waiting_since<=statement_timestamp()-interval '60 seconds' THEN 0 ELSE 1 END,
      CASE WHEN waiting_since<=statement_timestamp()-interval '60 seconds' THEN waiting_since END,
      CASE WHEN deadline_at<=statement_timestamp()+interval '5 seconds' THEN 0 ELSE 1 END,
      priority,deadline_at NULLS LAST,last_served_at NULLS FIRST,created_at,id LIMIT $9
  `,[GOOGLE_ISSUER,ownerSub,!!publishChat,
    objectiveLaneEnabled(appEnv,env),
    historyLaneEnabled(appEnv,env),
    routineLaneEnabled(appEnv,env),
    internalObjectiveScopes.map(scope=>JSON.stringify(scope)),objectives,maxCandidates,projectChatEnabled(env),!!publishChat&&cognitive,JSON.stringify(cognitiveMissionScope),!!publishMissionTool&&cognitive&&missionToolsEnabled(env)]);
  let advanced=0,failed=0,wake:WakeResult="EMPTY",attemptedChat=false,attemptedTool=false;
  const failures:Record<string,number>={};
  for(const row of rows){
    if(advanced>=maxRounds)break;
    try{
      switch(row.lane){
        case "CHAT":
          if(!publishChat||attemptedChat)break;
          {
            attemptedChat=true;
            const result=await publishChat(row.id);
            if(result==="EMPTY"){attemptedChat=false;break;}
            if(result==="PUBLISHED"||result==="REDELIVERY_POSSIBLE")advanced++;
            wake=combineWake(wake,result);
          }
          break;
        case "MISSION_TOOL":{
          if(!publishMissionTool||attemptedTool)break;
          attemptedTool=true;
          const published=await publishMissionTool(row.id);
          // Only an explicit no-op proves it is safe to try another candidate.
          if(published==="EMPTY"){attemptedTool=false;break;}
          wake=combineWake(wake,published);
          if(published==="PUBLISHED"||published==="REDELIVERY_POSSIBLE")advanced++;
          break;
        }
        case "COGNITIVE_MISSION":
          if(await advanceCognitiveMission(pool,ownerSub,row.id))advanced++;
          break;
        case "OBJECTIVE":
          if(await advanceChatAuditObjective(pool,ownerSub,row.id))advanced++;
          break;
        case "HISTORY":
          if(await advanceHistoryMission(pool,ownerSub,row.id))advanced++;
          break;
        case "ROUTINE":{
          const claimed=await claimHistory(pool,ownerSub,row.id);
          if(!claimed)break;
          if(claimed.next==="RUNNING")await finishHistory(pool,ownerSub,claimed);
          advanced++;
          break;
        }
      }
    }catch(error){failed++;const kind=queueFailure(error);failures[kind]=(failures[kind]??0)+1;}
  }
  return {advanced,failed,wake,...(failed?{failures}:{})};
}
