import {describe,expect,it} from "vitest";
import {acceptedQueueNotice,preserveHistorySnapshot} from "../../src/features/chat/accepted-queue-notice.js";
describe("accepted queue notice",()=>{
  it("distinguishes a received request from unsettled provider execution",()=>{
    expect(acceptedQueueNotice([{role:"USER",taskStatus:"QUEUED"},{role:"USER",taskStatus:"RECONCILING"}]))
      .toEqual({waiting:2,reconciling:1});
  });
  it("does not imply acceptance for local drafts, replies, terminal or superseded turns",()=>{
    expect(acceptedQueueNotice([{role:"USER"},{role:"ASSISTANT",taskStatus:"RUNNING"},
      {role:"USER",taskStatus:"COMPLETED"},{role:"USER",taskStatus:"RECONCILING",superseded:true}]))
      .toEqual({waiting:0,reconciling:0});
  });
});

describe("manual queue progress snapshot",()=>{
  it("keeps an existing snapshot on transient failure only for explicit manual reads",()=>{
    const manual={preserveSnapshotOnTransientFailure:true};
    expect(preserveHistorySnapshot(Error("BROWSER_REQUEST_TIMEOUT"),manual)).toBe(true);
    expect(preserveHistorySnapshot(Error("BROWSER_REQUEST_TIMEOUT"))).toBe(false);
    expect(preserveHistorySnapshot(Error("BROWSER_NETWORK_FAILURE"),manual)).toBe(true);
    for(const rejected of ["UNAUTHENTICATED","FORBIDDEN","NOT_FOUND","REQUEST_UNAVAILABLE"]){
      expect(preserveHistorySnapshot(Error(rejected),manual)).toBe(false);
    }
    expect(preserveHistorySnapshot(new SyntaxError("bad JSON"),manual)).toBe(false);
    expect(preserveHistorySnapshot(new TypeError("bad history shape"),manual)).toBe(false);
  });
});
