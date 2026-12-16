type QueueMessage={role:string;taskStatus?:string|null;superseded?:boolean};
const acceptedInProgress=new Set(["QUEUED","RUNNING","RECONCILING","RETRY_SCHEDULED"]);
export function acceptedQueueNotice(messages:readonly QueueMessage[]){
  let waiting=0,reconciling=0;
  for(const message of messages){
    if(message.role!=="USER"||message.superseded||!acceptedInProgress.has(message.taskStatus??""))continue;
    waiting++;
    if(message.taskStatus==="RECONCILING")reconciling++;
  }
  return {waiting,reconciling};
}

/** Manual progress reads may retain a valid snapshot on transient failure.
 * Session loss must always use the existing private-history invalidation. */
export function preserveHistorySnapshot(error:unknown,options?:{preserveSnapshotOnTransientFailure?:boolean}){
  return options?.preserveSnapshotOnTransientFailure===true&&
    error instanceof Error&&
    (error.message==="BROWSER_REQUEST_TIMEOUT"||error.message==="BROWSER_NETWORK_FAILURE");
}
