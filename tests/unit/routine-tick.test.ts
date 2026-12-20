import {beforeEach,describe,expect,it,vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {runLocalTick} from "../../src/server/routines/tick.js";

const {sweepDue,sweepLocalConditions,runVigia,claimCoalescedHistory,finishCoalescedHistory,advanceHistoryMission}=vi.hoisted(()=>({
  sweepDue:vi.fn(),sweepLocalConditions:vi.fn(),runVigia:vi.fn(),
  claimCoalescedHistory:vi.fn(),finishCoalescedHistory:vi.fn(),advanceHistoryMission:vi.fn(),
}));
vi.mock("../../src/server/routines/scheduler.js",()=>({sweepDue,sweepLocalConditions}));
vi.mock("../../src/server/routines/vigia.js",()=>({claimCoalescedHistory,finishCoalescedHistory,runVigia}));
vi.mock("../../src/server/missions/history.js",()=>({advanceHistoryMission}));

const pool={} as unknown as AuthPool;
const owner="synthetic-owner";
beforeEach(()=>{
  sweepDue.mockReset().mockResolvedValue({checked:2,queued:1,failed:0});
  sweepLocalConditions.mockReset().mockResolvedValue({checked:1,queued:1,completed:1,failed:0});
  runVigia.mockReset().mockResolvedValue(undefined);
  claimCoalescedHistory.mockReset().mockResolvedValue(null);
  finishCoalescedHistory.mockReset().mockResolvedValue(undefined);
  advanceHistoryMission.mockReset().mockResolvedValue(null);
});
describe("local tick composition",()=>{
  it("admits due routines, runs the vigia and advances missions until the queue drains",async()=>{
    advanceHistoryMission.mockResolvedValueOnce({task:"a",next:"RUNNING"}).mockResolvedValueOnce({task:"b",next:"COMPLETED"});
    await expect(runLocalTick(pool,owner,{routines:true,missions:true})).resolves.toEqual({checked:2,queued:1,failed:0});
    expect(sweepDue).toHaveBeenCalledExactlyOnceWith(pool,owner,{canStart:expect.any(Function)});
    expect(runVigia).toHaveBeenCalledExactlyOnceWith(pool,owner,expect.any(Function));
    expect(advanceHistoryMission).toHaveBeenCalledTimes(3);
    expect(sweepLocalConditions).not.toHaveBeenCalled();
  });
  it("continues independent sublanes after admission and VIGIA throw",async()=>{
    sweepDue.mockRejectedValueOnce(Error("private fixture detail"));
    runVigia.mockRejectedValueOnce(Error("private fixture detail"));
    await expect(runLocalTick(pool,owner,{routines:true,missions:true,localConditions:true}))
      .rejects.toThrow("ROUTINE_TICK_PARTIAL:ADMISSION,VIGIA");
    expect(advanceHistoryMission).toHaveBeenCalledTimes(1);
    expect(sweepLocalConditions).toHaveBeenCalledTimes(1);
    expect(sweepDue).toHaveBeenCalledTimes(1);
    expect(runVigia).toHaveBeenCalledTimes(1);
  });
  it("does not immediately reclaim a coalesced effect after a failed finish",async()=>{
    claimCoalescedHistory.mockResolvedValue({task:"t",fence:1,token:"vigia:x",next:"RUNNING"});
    finishCoalescedHistory.mockRejectedValueOnce(Error("lost connection"));
    await expect(runLocalTick(pool,owner,{routines:true,missions:true,localCoalescing:true}))
      .rejects.toThrow("ROUTINE_TICK_PARTIAL:COALESCED");
    expect(claimCoalescedHistory).toHaveBeenCalledTimes(1);
    expect(finishCoalescedHistory).toHaveBeenCalledTimes(1);
    expect(runVigia).toHaveBeenCalledTimes(1);
    expect(advanceHistoryMission).toHaveBeenCalledTimes(1);
  });
  it("still admits due routines when both workers are disabled",async()=>{
    await runLocalTick(pool,owner,{routines:false,missions:false});
    expect(sweepDue).toHaveBeenCalledTimes(1);
    expect(runVigia).not.toHaveBeenCalled();
    expect(advanceHistoryMission).not.toHaveBeenCalled();
  });
  it("does not start worker effects after the tick admission budget closes",async()=>{
    const canStart=()=>false;
    await runLocalTick(pool,owner,{routines:true,missions:true,localConditions:true,localCoalescing:true,canStart});
    expect(sweepDue).toHaveBeenCalledExactlyOnceWith(pool,owner,{allowCoalescing:true,canStart});
    expect(runVigia).not.toHaveBeenCalled();
    expect(advanceHistoryMission).not.toHaveBeenCalled();
    expect(sweepLocalConditions).not.toHaveBeenCalled();
    expect(claimCoalescedHistory).not.toHaveBeenCalled();
  });
  it("bounds mission advances per tick even when the queue never drains",async()=>{
    advanceHistoryMission.mockResolvedValue({task:"x",next:"RUNNING"});
    await runLocalTick(pool,owner,{routines:false,missions:true});
    expect(advanceHistoryMission).toHaveBeenCalledTimes(5);
  });
  it("reports partial admission failures after the workers ran",async()=>{
    sweepDue.mockResolvedValue({checked:3,queued:1,failed:2});
    await expect(runLocalTick(pool,owner,{routines:true,missions:true})).rejects.toThrow("ROUTINE_SWEEP_PARTIAL_2");
    expect(runVigia).toHaveBeenCalledTimes(1);
  });
  it("drains coalesced claims in the pilot lane and merges condition counts",async()=>{
    const claim={task:"t",fence:3,token:"vigia:x"};
    claimCoalescedHistory.mockResolvedValueOnce({...claim,next:"RUNNING"}).mockResolvedValue(null);
    const got=await runLocalTick(pool,owner,{routines:true,missions:false,localConditions:true,localCoalescing:true});
    expect(sweepDue).toHaveBeenCalledExactlyOnceWith(pool,owner,{allowCoalescing:true,canStart:expect.any(Function)});
    expect(claimCoalescedHistory).toHaveBeenCalledTimes(2);
    expect(finishCoalescedHistory).toHaveBeenCalledExactlyOnceWith(pool,owner,{...claim,next:"RUNNING"});
    expect(got).toEqual({checked:2,queued:1,failed:0,conditions:{checked:1,queued:1,completed:1,failed:0}});
  });
  it("does not finish a coalesced claim that did not start running",async()=>{
    claimCoalescedHistory.mockResolvedValueOnce({task:"t",fence:1,token:"vigia:y",next:"BLOCKED"}).mockResolvedValue(null);
    await runLocalTick(pool,owner,{routines:false,missions:false,localConditions:true,localCoalescing:true});
    expect(finishCoalescedHistory).not.toHaveBeenCalled();
  });
  it("bounds coalesced claims per tick",async()=>{
    claimCoalescedHistory.mockResolvedValue({task:"t",fence:1,token:"vigia:z",next:"BLOCKED"});
    await runLocalTick(pool,owner,{routines:false,missions:false,localConditions:true,localCoalescing:true});
    expect(claimCoalescedHistory).toHaveBeenCalledTimes(4);
  });
  it("reports partial condition failures in the pilot lane",async()=>{
    sweepLocalConditions.mockResolvedValue({checked:1,queued:0,completed:0,failed:1});
    await expect(runLocalTick(pool,owner,{routines:false,missions:false,localConditions:true}))
      .rejects.toThrow("ROUTINE_CONDITION_SWEEP_PARTIAL_1");
  });
});
