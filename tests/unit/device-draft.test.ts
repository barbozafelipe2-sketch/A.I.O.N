import {describe,expect,it} from "vitest";
import {clearOfflineDraft,mergeOfflineIntoComposer,readOfflineDraft,saveOfflineDraft} from "../../src/features/chat/device-draft.js";

function tab(){
  const entries=new Map<string,string>();
  return {getItem:(key:string)=>entries.get(key)??null,setItem:(k:string,v:string)=>{entries.set(k,v);},
    removeItem:(k:string)=>{entries.delete(k);}};
}
describe("explicit tab-local offline draft",()=>{
  it("round trips only in this tab and expires without getting transferred",()=>{
    const a=tab(),now=1_000_000;
    expect(readOfflineDraft(a,now)).toBe("");
    expect(saveOfflineDraft(a,"Rascunho ação 🧭",now)).toBe(true);
    expect(readOfflineDraft(a,now+100)).toBe("Rascunho ação 🧭");
    expect(readOfflineDraft(tab(),now+100)).toBe("");
    expect(readOfflineDraft(a,now+12*60*60*1000+1)).toBe("");
  });
  it("keeps existing editor text, validates bytes and supports discard",()=>{
    const a=tab();
    expect(mergeOfflineIntoComposer("Já digitado","Novo")).toBe("Já digitado\n\nNovo");
    expect(mergeOfflineIntoComposer("😀".repeat(6000),"X")).toBeNull();
    expect(saveOfflineDraft(a," ")).toBe(false);
    expect(saveOfflineDraft(a,"a".repeat(12_001))).toBe(false);
    expect(saveOfflineDraft(a,"X")).toBe(true);
    expect(clearOfflineDraft(a)).toBe(true);
    expect(readOfflineDraft(a)).toBe("");
  });
});
