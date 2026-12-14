import {z} from "zod";
import type {AuthClient} from "../auth/identity.js";

import {resolveRegisteredTool,toolSchemaVersion} from "./tool-registry.js";
const id=z.string().uuid();
const scopeSchema=z.object({userId:id,conversationId:id,taskId:id}).strict();
type Scope=z.infer<typeof scopeSchema>;
const statuses=z.string().regex(/^[A-Z_]{1,32}$/);

const registered={
  aion_recent_chat_status:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",limit:5,targetKind:"CHAT",scope:null},
  aion_recent_mission_status:{channel:"BRAIN_PROPOSAL",risk:"READ_ONLY",limit:5,targetKind:"MISSION",scope:null},
  aion_chat_status_snapshot:{channel:"APPROVED_OBJECTIVE",risk:"READ_ONLY",limit:50,targetKind:"CHAT",scope:{objectiveExecutor:"INTERNAL_CHAT_AUDIT_V1",effect:"NONE"}},
  aion_mission_status_snapshot:{channel:"APPROVED_OBJECTIVE",risk:"READ_ONLY",limit:50,targetKind:"MISSION",scope:{objectiveExecutor:"INTERNAL_MISSION_AUDIT_V1",effect:"NONE"}},
} as const;
type ToolId=keyof typeof registered;
export const internalToolVersion=toolSchemaVersion;

/** Server-owned catalog. The caller, not a model argument, provides the
 * scope, channel and authorization. No dynamic imports, remote URLs, files,
 * command execution, provider calls or side effects live in this dispatcher. */
export async function dispatchInternalRead(db:AuthClient,request:{
  toolId:ToolId;schemaVersion:string;args:unknown;
},trusted:{scope:Scope;channel:"BRAIN_PROPOSAL"|"APPROVED_OBJECTIVE";enabled:boolean}){
  const name=request.toolId;
  const registration=Object.hasOwn(registered,name)?registered[name]:null;
  const scope=scopeSchema.safeParse(trusted.scope);
  if(!trusted.enabled||!scope.success||resolveRegisteredTool(request,trusted.channel)?.risk!=="READ_ONLY"||
    !registration||registration.channel!==trusted.channel)throw Error("INTERNAL_TOOL_NOT_AUTHORIZED");
  const {userId,conversationId,taskId}=scope.data;
  const expectedKind=registration.channel==="BRAIN_PROPOSAL"?"CHAT":"MISSION";
  const {rows:[allowed]}=await db.query(`
    SELECT t.id FROM tasks t JOIN users u ON u.id=t.user_id AND u.status='ACTIVE'
    JOIN conversations c ON c.id=t.conversation_id AND c.user_id=t.user_id AND c.kind='MAIN'
    WHERE t.user_id=$1 AND t.conversation_id=$2 AND t.id=$3 AND t.project_id IS NULL AND t.kind=$4
      AND t.cancel_requested_at IS NULL AND t.pause_requested_at IS NULL
      AND ( ($4='CHAT' AND t.status IN ('RUNNING','RECONCILING'))
         OR ($4='MISSION' AND t.status='QUEUED' AND t.authorized_scope=$5::jsonb) )
  `,[userId,conversationId,taskId,expectedKind,JSON.stringify(registration.scope)]);
  if(!allowed)throw Error("INTERNAL_TOOL_SCOPE_CHANGED");
  const {rows}=await db.query<{status:string;reason_code:string|null}>(`
    SELECT status,CASE WHEN kind='CHAT' THEN reason_code ELSE NULL END AS reason_code FROM tasks WHERE user_id=$1 AND conversation_id=$2 AND id<>$3
      AND project_id IS NULL AND kind=$5
    ORDER BY created_at DESC,id DESC LIMIT $4
  `,[userId,conversationId,taskId,registration.limit,registration.targetKind]);
  return z.array(z.object({status:statuses,reason_code:z.string().nullable()}).strict()).max(registration.limit).parse(rows);
}
