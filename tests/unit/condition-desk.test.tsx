import {expect,it,describe} from "vitest";
import {renderToStaticMarkup} from "react-dom/server";
import {buildConditionDraft,readRoutineDesk} from "../../src/features/routines/condition-editor.js";
import {OccurrenceConditions} from "../../src/features/routines/OccurrenceConditions.js";

const id="22c74725-f2c4-4df2-815f-8202b77be915";
const source="4ccc47a0-eaf1-489d-9adf-b94c9e36acf7";
const rev="5c7746b1-815d-44c4-8c54-601c9e10724f";
const base={id,name:"Condição privada",revisionId:rev,specHash:"a".repeat(64),enabled:false,
  version:2,scheduleVersion:1,nextDueAt:null,approvalStatus:null,expiresAt:null,expired:null,hasGrants:false};
const row={...base,spec:{objective:"Registro",acceptanceCriteria:["Verificado"],scope:{read:true},
  schedule:{kind:"CONDITION",condition:{source:"VERIFIED_SCHEDULED_COMPLETION_COUNT",routineId:source,operator:"GTE",threshold:4}}}};
const regular={...base,id:source,name:"Rotina de origem",hasGrants:true,approvalStatus:"APPROVED",
  spec:{objective:"Contar",acceptanceCriteria:["Verificado"],scope:{read:true},latePolicy:"SKIP",maxLatenessSeconds:60,
    schedule:{kind:"DAILY",timezone:"UTC",startAt:"2026-12-01T00:00:00.000Z"}}};
const draft=()=>{
  const f=new FormData();f.set("name"," Uma condição ");f.set("sourceRoutineId",source);
  f.set("threshold","4");f.set("confirm","on");return f;
};
describe("private condition routine controls",()=>{
  it("keeps existing calendar results usable without adding the private capability",()=>{
    expect(readRoutineDesk({items:[regular],workerEnabled:false})).toMatchObject({items:[{id:source}],conditions:[]});
    expect(()=>readRoutineDesk({items:[row],workerEnabled:false})).toThrow("CONDITION_AUTHORING_UNAVAILABLE");
  });
  it("accepts private conditions returned by the existing opted-in handler",()=>{
    const data=readRoutineDesk({items:[row,regular],workerEnabled:false,conditionAuthoringAvailable:true});
    expect(data.items).toHaveLength(1);expect(data.conditions).toHaveLength(1);
    const markup=renderToStaticMarkup(<OccurrenceConditions conditions={data.conditions} sources={data.items}
      pendingOnly={false} busy={false} submit={async()=>false} onNotice={()=>{}}/>);
    expect(markup).toContain("Rotina de origem");
    expect(markup).toContain("4 conclusões verificadas");
    expect(markup).toContain("Aprovar versão");
    expect(markup).not.toContain(">Ativar<");
  });
  it("offers activation only when the private server advertises it and the approval is live",()=>{
    const server={items:[{...row,approvalStatus:"APPROVED",expired:false},regular],workerEnabled:false,
      conditionAuthoringAvailable:true,conditionActivationAvailable:true};
    const data=readRoutineDesk(server);
    const markup=(activationAvailable:boolean)=>renderToStaticMarkup(<OccurrenceConditions
      conditions={data.conditions} sources={data.items} pendingOnly={false} busy={false}
      activationAvailable={activationAvailable} submit={async()=>false} onNotice={()=>{}}/>);
    expect(markup(true)).toContain(">Ativar<");
    expect(markup(false)).not.toContain(">Ativar<");
    expect(()=>readRoutineDesk({...server,conditionAuthoringAvailable:undefined})).toThrow();
  });
  it("sends only approved contract parameters; blocks unsupported source and invalid limits",()=>{
    const form=draft();
    expect(buildConditionDraft(form,rev,[source])).toEqual({clientRequestId:rev,name:"Uma condição",confirmScope:true,
      spec:{kind:"CONDITION",sourceRoutineId:source,threshold:4}});
    expect(()=>buildConditionDraft(form,rev,[id])).toThrow();
    form.set("threshold","100001");expect(()=>buildConditionDraft(form,rev,[source])).toThrow();
    form.set("threshold","1.1");expect(()=>buildConditionDraft(form,rev,[source])).toThrow();
  });
});
