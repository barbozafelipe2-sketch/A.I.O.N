import {describe,expect,it,vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {sweepHostedQueue} from "../../src/server/queue/hosted-queue.js";

const limits={dailyLimitMicrousd:1000,monthlyLimitMicrousd:1000,missionLimitMicrousd:1000};
const ownerId="synthetic-owner";
describe("hosted recovery sweep isolation",()=>{
  it("visits later tasks and redrives wakes despite one failed checkpoint",async()=>{
    const query=vi.fn().mockResolvedValueOnce({rows:[{id:"expired"}]})
      .mockResolvedValueOnce({rows:[{id:"waiting"}]})
      .mockResolvedValueOnce({rows:[{id:"unreadable"},{id:"valid"}]});
    const release=vi.fn(),commands=vi.fn().mockResolvedValue({rows:[]});
    const pool={connect:async()=>({query:(sql:string,params?:unknown[])=>sql.includes("WITH due")?query(sql,params):commands(sql,params),release})} as unknown as AuthPool;
    const recover=vi.fn().mockRejectedValueOnce(Error("private bad checkpoint")).mockResolvedValueOnce("COMPLETED");
    const resume=vi.fn().mockResolvedValue(false),expire=vi.fn().mockResolvedValue("RECONCILING"),redrive=vi.fn().mockResolvedValue(1);
    const got=await sweepHostedQueue({pool,ownerId,limits,executor:{recover}},{resume,expire,redrive});
    expect(got).toEqual({attempted:4,failed:1,failures:{QUEUE_OPERATION_FAILED:1}});
    expect(query.mock.calls.every(([,params])=>JSON.stringify(params)===JSON.stringify([ownerId,false]))).toBe(true);
    expect(expire.mock.calls).toEqual([[pool,ownerId,"expired"]]);
    expect(recover.mock.calls).toEqual([["unreadable"],["valid"]]);
    expect(redrive).toHaveBeenCalledExactlyOnceWith({query:expect.any(Function)},ownerId,false);
    expect(commands.mock.calls.filter(([sql])=>sql.includes("statement_timeout"))).toHaveLength(3);
    expect(release).toHaveBeenCalledTimes(3);
  });
  it("reports a failed discovery without inventing a recovered task or skipping unrelated cohorts",async()=>{
    const query=vi.fn().mockRejectedValueOnce(Error("unavailable")).mockResolvedValueOnce({rows:[{id:"waiting"}]}).mockResolvedValueOnce({rows:[]});
    const release=vi.fn(),commands=vi.fn().mockResolvedValue({rows:[]});
    const pool={connect:async()=>({query:(sql:string,params?:unknown[])=>sql.includes("WITH due")?query(sql,params):commands(sql,params),release})} as unknown as AuthPool;
    const recover=vi.fn(),resume=vi.fn().mockResolvedValue(true),expire=vi.fn(),redrive=vi.fn().mockResolvedValue(0);
    expect(await sweepHostedQueue({pool,ownerId,limits,executor:{recover}},{resume,expire,redrive})).toEqual({attempted:1,failed:1,failures:{QUEUE_OPERATION_FAILED:1}});
    expect(resume).toHaveBeenCalledExactlyOnceWith(pool,ownerId,"waiting",limits);
    expect(recover).not.toHaveBeenCalled();
    expect(expire).not.toHaveBeenCalled();
    expect(redrive).toHaveBeenCalledTimes(1);
    expect(commands.mock.calls.some(([sql])=>sql==="ROLLBACK")).toBe(true);
    expect(release).toHaveBeenCalledTimes(3);
  });
});
