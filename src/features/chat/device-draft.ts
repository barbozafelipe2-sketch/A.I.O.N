/** An explicit, tab-local offline draft. Never put it in Cache Storage or submit it. */
export const offlineDraftKey="aion.offline-draft.tab.v1";
const maxAge=12*60*60*1000;
const fits=(s:string)=>!!s.trim()&&s.length<=12000&&new TextEncoder().encode(s).byteLength<=24000;
type Store=Pick<Storage,"getItem"|"setItem"|"removeItem">;
export function readOfflineDraft(store:Store,now=Date.now()){
  try{
    const raw=store.getItem(offlineDraftKey);
    if(!raw)return "";
    const v=JSON.parse(raw) as {text?:unknown;savedAt?:unknown};
    if(typeof v.text!=="string"||typeof v.savedAt!=="number"||!Number.isFinite(v.savedAt)||
      v.savedAt>now||now-v.savedAt>maxAge||!fits(v.text)){store.removeItem(offlineDraftKey);return "";}
    return v.text;
  }catch{return "";}
}
export function saveOfflineDraft(store:Store,text:string,now=Date.now()){
  if(!fits(text))return false;
  try{store.setItem(offlineDraftKey,JSON.stringify({text,savedAt:now}));return true;}catch{return false;}
}
export function clearOfflineDraft(store:Store){
  try{store.removeItem(offlineDraftKey);return true;}catch{return false;}
}
export function mergeOfflineIntoComposer(current:string,draft:string){
  if(!fits(draft))return null;
  const next=current.trim()?current+"\n\n"+draft:draft;
  return new TextEncoder().encode(next).byteLength<=24000?next:null;
}
