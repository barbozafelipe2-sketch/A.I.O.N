import {describe,expect,it} from "vitest";
import {historyOperation,historyObjective,historyCriterion} from "../../src/shared/history-contract.js";
import {type Routine} from "../../src/features/routines/editor.js";
import {matchesRoutine,routineDisplayStatus} from "../../src/features/routines/display-status.js";

const pending:Routine={
  id:"cff2dbb8-50ad-417c-87c4-21c24c4cc3c7",name:"Rotina de teste",version:1,scheduleVersion:1,
  revisionId:"e75001af-2717-44ee-82ca-00cd467ebde7",specHash:"fixture",enabled:false,
  nextDueAt:"2030-01-01T09:00:00.000Z",approvalStatus:null,expiresAt:null,expired:false,hasGrants:false,
  spec:{operation:historyOperation,objective:historyObjective,acceptanceCriteria:[historyCriterion],scope:{read:true},
    latePolicy:"SKIP",maxLatenessSeconds:300,schedule:{kind:"ONCE",timezone:"UTC",startAt:"2030-01-01T09:00:00.000Z"}},
};

describe("estado da rotina na interface",()=>{
  it("separa aprovação, pausa e agenda ativa sem inferir execução",()=>{
    const approved={...pending,approvalStatus:"APPROVED"};
    const active={...approved,enabled:true};
    expect([pending,approved,active].map(routineDisplayStatus)).toEqual(["REVIEW","APPROVED_PAUSED","ACTIVE"]);
    expect([pending,approved,active].filter(r=>matchesRoutine(r,"review"))).toEqual([pending]);
    expect([pending,approved,active].filter(r=>matchesRoutine(r,"active"))).toEqual([active]);
  });
  it("preserva revogação e vencimento mesmo sem próximo horário",()=>{
    expect(routineDisplayStatus({...pending,nextDueAt:null})).toBe("ENDED");
    expect(routineDisplayStatus({...pending,nextDueAt:null,approvalStatus:"REVOKED",expired:true})).toBe("REVOKED");
    expect(routineDisplayStatus({...pending,nextDueAt:null,approvalStatus:"APPROVED",expired:true})).toBe("EXPIRED");
    expect(matchesRoutine({...pending,expired:true},"review")).toBe(false);
  });
  it("não presume aprovação para estado novo ou operação sem suporte",()=>{
    const unknown={...pending,approvalStatus:"REPLACEMENT",enabled:true};
    const unsupported={...pending,spec:{...pending.spec,scope:{write:true}}};
    for(const r of [unknown,unsupported]){
      expect(routineDisplayStatus(r)).toBe("UNAVAILABLE");
      expect(matchesRoutine(r,"review")).toBe(false);
      expect(matchesRoutine(r,"active")).toBe(false);
      expect(matchesRoutine(r,"all")).toBe(true);
    }
  });
});
