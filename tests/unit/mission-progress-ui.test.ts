import {describe,expect,it} from "vitest";
import {missionGroups,missionInGroup,missionPlanProgress} from "../../src/features/missions/mission-progress.js";
describe("visible mission groups",()=>{
  it.each([["QUEUED","active"],["RUNNING","active"],["RETRY_SCHEDULED","active"],
    ["WAITING_APPROVAL","waiting"],["RECONCILING","waiting"],["BLOCKED","waiting"],
    ["PARTIAL","interrupted"],["FAILED","interrupted"],["PAUSED","interrupted"],["COMPLETED","complete"]])(
    "assigns %s to one group only",(status,group)=>{
      expect(missionGroups.filter(g=>missionInGroup(status,g))).toEqual(["all",group]);
    });
  it("never assigns an unfamiliar state to a misleading category",()=>{
    expect(missionGroups.filter(g=>missionInGroup("PROVIDER_NEW_STATE",g))).toEqual(["all"]);
  });
  it("counts only registered stages in the live plan",()=>{
    expect(missionPlanProgress(["DONE","COMPLETED","WAITING","RUNNING","FAILED","SUPERSEDED"].map(status=>({status})))).toEqual({total:5,recorded:2});
    expect(missionPlanProgress([])).toEqual({total:0,recorded:0});
  });
});
