import {afterEach,describe,expect,it,vi} from "vitest";
import {timeChatPhase} from "../../src/server/queue/chat-timing.js";

const id="aa9333bf-0772-4357-b2d7-0716ad79007a";
afterEach(()=>vi.restoreAllMocks());
describe("chat worker phase timing",()=>{
  it("returns the original result without recording its data",async()=>{
    const log=vi.spyOn(console,"log").mockImplementation(()=>{});
    const result={text:"private response"};
    expect(await timeChatPhase(id,"model_step",async()=>result)).toBe(result);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      requestId:id,event:"chat.worker.model_step",outcome:"RETURNED",durationMs:expect.any(Number),
    });
  });
  it("keeps misses distinct from errors and does not retry work",async()=>{
    const log=vi.spyOn(console,"log").mockImplementation(()=>{});
    const err=new Error("private diagnostic");
    const work=vi.fn().mockRejectedValueOnce(err);
    await expect(timeChatPhase(id,"claim",async()=>null)).resolves.toBeNull();
    await expect(timeChatPhase(id,"claim",work)).rejects.toBe(err);
    expect(work).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.map(([line])=>JSON.parse(String(line)).outcome)).toEqual(["NO_CLAIM","FAILED"]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });
  it("never emits arbitrary IDs or lets logging change an outcome",async()=>{
    const log=vi.spyOn(console,"log").mockImplementation(()=>{throw new Error("logging down");});
    await expect(timeChatPhase("private.invalid","claim",async()=>"ok")).resolves.toBe("ok");
    expect(log).not.toHaveBeenCalled();
    await expect(timeChatPhase(id,"settle_and_project",async()=>"ok")).resolves.toBe("ok");
    expect(log).toHaveBeenCalledTimes(1);
  });
});
