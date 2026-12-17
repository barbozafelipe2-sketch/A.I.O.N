import type {AuthPool} from "../auth/identity.js";
import type {Wake} from "./outbox.js";

export const accountChatTransportVersion="netlify-background-v1";
type WakeSend=(wake:Wake)=>Promise<{accepted:boolean}>;
type WakeProbe=(wake:Wake)=>Promise<unknown>;
type WakeScope={account_chat:boolean;transport:string|null};

/** Resolve immutable task scope/version before choosing a sender. */
export async function chatWakeScope(pool:Pick<AuthPool,"query">,ownerId:string,wake:Wake){
  const {rows:[row]}=await pool.query<WakeScope>(
    "SELECT (t.project_id IS NULL AND t.root_task_id IS NULL) AS account_chat, t.acceptance->>'chatWakeTransport' AS transport FROM tasks t WHERE t.user_id=$1 AND t.id=$2 AND t.version=$3 AND t.kind='CHAT'",
    [ownerId,wake.taskId,wake.expectedVersion]);
  return row??null;
}

export function hostedChatWakeRouting(pool:Pick<AuthPool,"query">,ownerId:string,native:WakeSend,
  scoped:{send:WakeSend;probe?:WakeProbe}|null){
  const send:WakeSend=async wake=>{
    const scope=await chatWakeScope(pool,ownerId,wake);
    if(!scope)return {accepted:false};
    // A delivery error is not proof the native worker did not receive it.
    // Personal turns never fall back to AWL; SQL recovery keeps the same id.
    return scope.account_chat?native(wake):(scoped?.send??native)(wake);
  };
  const scopedProbe=scoped?.probe;
  const probe:WakeProbe|undefined=scopedProbe?async wake=>{
    const scope=await chatWakeScope(pool,ownerId,wake);
    if(scope&&!scope.account_chat)return scopedProbe(wake);
  }:undefined;
  return {send,probe};
}

export async function acceptsLegacyChatWake(pool:Pick<AuthPool,"query">,ownerId:string,wake:Wake){
  const scope=await chatWakeScope(pool,ownerId,wake);
  return !!scope&&(!scope.account_chat||scope.transport===null);
}
