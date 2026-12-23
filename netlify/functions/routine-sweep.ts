import {hostedPrivateBackupConfig,runHostedPrivateBackup} from "../../src/server/operations/hosted-private-backup.js";
import {productionFeature} from "../../src/server/config/production-feature.js";
import {hostedRecoveryEnabled,nativeChatTransportReady} from "../../src/server/queue/native-chat-transport.js";
import {GOOGLE_ISSUER} from "../../src/server/auth/oidc.js";
import {sharedCoreDispatchEnabled} from "../../src/server/queue/core-dispatch.js";
import {missionSweepEnabled,routineLaneEnabled,historyLaneEnabled,objectiveLaneEnabled} from "../../src/server/queue/shared-queue-config.js";
import {runMaintenanceLanes,type MaintenanceLane} from "../../src/server/queue/maintenance-lanes.js";
import {dailyBriefingEnabled,deliverDailyBriefing} from "../../src/server/operations/daily-briefing-delivery.js";
import {configuredWebPush,drainWebPush,sweepWebPush} from "../../src/server/notifications/web-push.js";
import {privateRoutinePilotReady} from "../../src/server/routines/private-pilot.js";
import type {Config} from "@netlify/functions";
import {randomUUID} from "node:crypto";
import {logEvent} from "../../src/server/observability/log.js";
import {getRuntime} from "../../src/server/http/runtime.js";
import {runLocalTick} from "../../src/server/routines/tick.js";
import {documentMissionEnabled} from "../../src/server/chat/document-mission.js";
import {artifactFeatureEnabled,exportEnabled,productionQueueEnabled} from "../../src/server/artifacts/flags.js";
import {advanceChatAuditObjective} from "../../src/server/missions/chat-audit-executor.js";

export default async function routineSweep(){
  const fullSweep=process.env.AION_ROUTINE_SWEEP_ENABLED==="1";
  const nativeChat=!fullSweep&&nativeChatTransportReady(process.env);
  const artifactProduction=productionQueueEnabled()||documentMissionEnabled();
  const chatExport=exportEnabled();
  const cleanup=artifactFeatureEnabled()&&productionFeature(process.env,"AION_PRIVATE_STORAGE_ENABLED");
  const briefing=dailyBriefingEnabled();
  const push=process.env.APP_ENV==="production"?configuredWebPush():null;
  const memory=productionFeature(process.env,"AION_SUMMARY_CHAT_RECALL_ENABLED")&&productionFeature(process.env,"AION_MEMORY_CONSOLIDATION_ENABLED");
  const backup=productionFeature(process.env,"AION_BACKUP_SNAPSHOT_ENABLED")&&productionFeature(process.env,"AION_BACKUP_ENABLED");
  const recoverable=backup&&!!hostedPrivateBackupConfig();
  if(!fullSweep&&!nativeChat&&!artifactProduction&&!chatExport&&!cleanup&&!briefing&&!push&&!memory&&!backup)return;
  // An isolated pilot is never eligible for the ordinary scheduler, even
  // after disabling the pilot or losing the independent database binding.
  const pilotSite=process.env.SITE_NAME==="aion-f04-pilot" ||
    (!!process.env.SITE_ID&&process.env.SITE_ID===process.env.AION_F04_PILOT_SITE_ID) ||
    (process.env.SITE_NAME?.toLowerCase()!=="aion-agent"&&[process.env.AION_F04_PRIVATE_PILOT_ENABLED,process.env.AION_F04_PILOT_SITE_ID,process.env.AION_F04_PILOT_DATABASE_NAME].some(v=>v!==undefined));
  const sweepStarted=performance.now();
  const rt=getRuntime();
  const {authPool,config}=rt;
  if(pilotSite){
    if(!fullSweep)return;
    if(!authPool || !config.ownerGoogleSub ||
      !await privateRoutinePilotReady(authPool,config.ownerGoogleSub)) return;
    // Do not run non-pilot mission types in this disposable project.
    await runLocalTick(authPool,config.ownerGoogleSub,{
      routines:true,missions:false,localConditions:true,localCoalescing:true,
      canStart:()=>performance.now()+8_000<=sweepStarted+16_000,
    });
    return;
  }
  if(!authPool || !config.ownerGoogleSub) throw Error("ROUTINE_STORAGE_UNAVAILABLE");
  const ownerSub=config.ownerGoogleSub;
  const now=Date.now();
  const shared=sharedCoreDispatchEnabled(config.appEnv,process.env);
  const routines=routineLaneEnabled(config.appEnv,process.env);
  const histories=historyLaneEnabled(config.appEnv,process.env);
  const objectives=objectiveLaneEnabled(config.appEnv,process.env);
  const routineLane:MaintenanceLane={id:"ROUTINES",run:async({canStart})=>{
    await runLocalTick(authPool,ownerSub,{routines:!shared&&routines,missions:!shared&&histories,
      admitScheduled:routines,canStart});
  }};
  const coreLane:MaintenanceLane={id:"CORE_DISPATCH",run:async()=>{
    const {runHostedCoreTurn}=await import("../../src/server/queue/hosted-queue.js");
    if((await runHostedCoreTurn(rt))?.failed)throw Error("CORE_DISPATCH_PARTIAL");
  }};
  const objectiveLane:MaintenanceLane={id:"OBJECTIVES",run:async()=>{await advanceChatAuditObjective(authPool,ownerSub);}};
  // The briefing has a narrow local-time delivery window. Check it before
  // the rotating maintenance budget; outside that window it performs no SQL.
  let briefingFailed=false;
  if(briefing)try{await deliverDailyBriefing(authPool,ownerSub,now);}
  catch{briefingFailed=true;logEvent({requestId:randomUUID(),event:"daily_briefing.delivery",outcome:"failed",errorCode:"DAILY_BRIEFING_DELIVERY_FAILED"});}
  const memoryLane:MaintenanceLane={id:"MEMORY_CONSOLIDATION",run:async()=>{
    const {sweepConsolidation}=await import("../../src/server/memory/consolidation.js");
    const {projectsEnabled}=await import("../../src/server/projects/capabilities.js");
    await sweepConsolidation(authPool,ownerSub,projectsEnabled()&&productionFeature(process.env,"AION_PROJECT_MEMORY_ENABLED"));
  }};
  const pushLane:MaintenanceLane={id:"WEB_PUSH",run:async({canStart})=>{
    if(push)await drainWebPush(canStart,()=>sweepWebPush(authPool,ownerSub,push));
  }};
  const backupLane:MaintenanceLane={
    id:"BACKUP_SNAPSHOT",run:async()=>{
      const {composeHostedBackup,runBackupAutomation}=await import("../../src/server/operations/backup-automation.js");
      const outcome=await runBackupAutomation(composeHostedBackup(authPool),{
        nowMs:now,purgeEnabled:process.env.AION_BACKUP_RETENTION_PURGE_ENABLED==="1"});
      if(outcome.ran&&outcome.backup&&!outcome.backup.stored)
        throw Error("BACKUP_SNAPSHOT_PROBLEMS:"+outcome.backup.problems.map(p=>p.type).join(","));
    }
  };
  const privateBackupLane:MaintenanceLane={id:"BACKUP_PRIVATE",run:async()=>{
    await runHostedPrivateBackup(authPool,ownerSub);
  }};
  const runLanes=async(lanes:readonly MaintenanceLane[])=>{
    const sweepRequestId=randomUUID();
    try{
      await runMaintenanceLanes(lanes,now,()=>performance.now(),sweepStarted,lane=>{
        logEvent({requestId:sweepRequestId,event:"maintenance.admission",outcome:"deferred",
          errorCode:"MAINTENANCE_DEFERRED_"+lane});
      });
    }catch(error){
      if(briefingFailed&&error instanceof Error&&error.message.startsWith("AION_MAINTENANCE_PARTIAL:"))
        throw Error(error.message+",BRIEFING");
      throw error;
    }
    if(briefingFailed)throw Error("AION_MAINTENANCE_PARTIAL:BRIEFING");
  };
  const artifactLane:MaintenanceLane={
    id:"ARTIFACT_PRODUCTION",run:async()=>{
      const {consumeProduction}=await import("../../src/server/artifacts/production-queue.js");
      await consumeProduction(authPool,ownerSub);
    }
  };
  const exportLane:MaintenanceLane={id:"CHAT_EXPORT",run:async()=>{
    const {consumeChatExport}=await import("../../src/server/artifacts/chat-export.js");
    await consumeChatExport(authPool,ownerSub,config.sessionSecret?{
      ownerSub,origin:config.appOrigin,secret:config.sessionSecret,
      keys:config.oauthEncryptionKeys,env:process.env}:undefined);
  }};
  const cleanupLane:MaintenanceLane={
    id:"ORPHAN_CLEANUP",run:async()=>{
      const {runOrphanCleanup,createPostgresOrphanCleanup}=await import("../../src/server/storage/orphan-cleanup.js");
      const {netlifyPrivateObjects}=await import("../../src/server/storage/private-object-store.js");
      const {fileLimit}=await import("../../src/server/files/codec.js");
      const result=await runOrphanCleanup(createPostgresOrphanCleanup(authPool),netlifyPrivateObjects(fileLimit),{limit:4});
      if(result.failures.length>0)throw Error("ORPHAN_CLEANUP_PARTIAL");
    }
  };
  // Native scheduling also advances approved zero-cost routines and missions;
  // it does not activate general backup, purge, or unrelated maintenance.
  if(!fullSweep){
    const recoverNativeChat=async()=>{
      const {recoverHostedChat}=await import("../../src/server/queue/hosted-queue.js");
      const accountOnly=!missionSweepEnabled(config.appEnv,process.env);
      if(await recoverHostedChat(rt,process.env,!shared||accountOnly,accountOnly)==="RECOVERY_PARTIAL")
        throw Error("HOSTED_CHAT_RECOVERY_PARTIAL");
    };
    const chatLane:MaintenanceLane={id:"CHAT_RECOVERY",run:recoverNativeChat};
    await runLanes([...(routines||histories?[routineLane]:[]),...(nativeChat?[chatLane]:[]),
      ...(shared?[coreLane]:[]),...(!shared&&objectives?[objectiveLane]:[]),
      ...(artifactProduction?[artifactLane]:[]),...(chatExport?[exportLane]:[]),...(cleanup?[cleanupLane]:[]),...(push?[pushLane]:[]),...(memory?[memoryLane]:[]),...(backup?[backupLane]:[]),...(recoverable?[privateBackupLane]:[])]);
    return;
  }
  const lanes:MaintenanceLane[]=routines||histories?[routineLane]:[];
  if(chatExport)lanes.push(exportLane);
  if(artifactProduction)lanes.push(artifactLane);
  if(cleanup)lanes.push(cleanupLane);
  if(!shared&&objectives)lanes.push(objectiveLane);
  if(hostedRecoveryEnabled(process.env))lanes.push({
    id:"CHAT_RECOVERY",run:async()=>{
      const {recoverHostedChat}=await import("../../src/server/queue/hosted-queue.js");
      const {ownerChatPilotEnabled,paidExecutionEnabled}=await import("../../src/server/queue/platform-executor.js");
      const accountPilot=ownerChatPilotEnabled()&&!paidExecutionEnabled();
      if(await recoverHostedChat(rt,process.env,!shared||accountPilot)==="RECOVERY_PARTIAL")throw Error("HOSTED_CHAT_RECOVERY_PARTIAL");
    }
  });
  if(shared)lanes.push(coreLane);
  if(push)lanes.push(pushLane);
  if(memory)lanes.push(memoryLane);
  if(process.env.AION_OPS_ALERTS_ENABLED==="1")lanes.push({
    id:"OPS_ALERTS",run:async()=>{
      const {deliverOwnerAlerts}=await import("../../src/server/operations/ops-alerts.js");
      const {rows:[owner]}=await authPool.query<{id:string}>(
        "SELECT id FROM users WHERE google_issuer=$1 AND google_sub=$2 AND status='ACTIVE'",
        [GOOGLE_ISSUER,ownerSub]);
      if(owner)await deliverOwnerAlerts(authPool,owner.id,process.env,now);
    }
  });
  if(backup)lanes.push(backupLane);
  if(recoverable)lanes.push(privateBackupLane);
  await runLanes(lanes);
}
export const config:Config={schedule:"*/15 * * * *"};
