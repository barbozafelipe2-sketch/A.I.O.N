export const isChatNearBottom=(scrollTop:number,scrollHeight:number,clientHeight:number)=>
  scrollHeight-clientHeight-scrollTop<=32;

type Update={following:boolean;scrollHeight:number;scrollTop:number;prepended:boolean;anchorDelta:number|null};
export function chatScrollAfterUpdate(state:Update):number|null{
  if(state.following)return state.scrollHeight;
  if(state.prepended&&state.anchorDelta!==null)return Math.max(0,state.scrollTop+state.anchorDelta);
  return null;
}
