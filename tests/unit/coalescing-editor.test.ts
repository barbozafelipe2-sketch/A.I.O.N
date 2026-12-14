import {describe,expect,it} from "vitest";
import {buildDraft} from "../../src/features/routines/editor.js";
import {readRoutineDesk} from "../../src/features/routines/condition-editor.js";
import {historyCriterion,historyObjective,historyOperation} from "../../src/shared/history-contract.js";

const id="22c74725-f2c4-4df2-815f-8202b77be915";
function form(){
  const f=new FormData();
  for(const [k,v] of Object.entries({name:"Agrupamento",confirm:"on",kind:"INTERVAL",startAt:"2030-01-01T12:00",
    interval:"60",latePolicy:"COALESCE",lateness:"120",limit:"99"}))f.set(k,v);
  return f;
}
describe("F04 coalescing authoring capability",()=>{
  it("refuses the grouped policy unless the caller explicitly enables the private form",()=>{
    expect(()=>buildDraft(form(),id)).toThrow("Escolha uma política de atraso disponível.");
  });
  it("sends only the approved history purpose and no catch-up count for grouped recovery",()=>{
    const x=buildDraft(form(),id,undefined,{allowCoalescing:true});
    expect(x).toMatchObject({clientRequestId:id,confirmScope:true,spec:{
      latePolicy:"COALESCE",operation:historyOperation,objective:historyObjective,acceptanceCriteria:[historyCriterion],
      scope:{read:true},maxLatenessSeconds:120,
    }});
    expect(x.spec).not.toHaveProperty("maxCatchUp");
  });
  it("does not infer activation from authoring and rejects activation-only capability",()=>{
    const data={items:[],workerEnabled:false,coalescingAuthoringAvailable:true};
    expect(readRoutineDesk(data).coalescingActivationAvailable).toBeUndefined();
    expect(()=>readRoutineDesk({items:[],workerEnabled:false,coalescingActivationAvailable:true})).toThrow();
    expect(readRoutineDesk({...data,coalescingActivationAvailable:true}).coalescingActivationAvailable).toBe(true);
  });
});
