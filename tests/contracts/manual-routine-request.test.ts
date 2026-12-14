import {describe,expect,it} from "vitest";
import {inspectManualRequest,readManualRequest,rememberManualRequest} from "../../src/features/routines/manual-request.js";

const first="0931e98e-0a7e-4cf4-902b-64493599a568";
const second="ebf2fc32-89c3-47de-9013-8a39b3aaedd8";
const pending={clientRequestId:"ed51790e-b310-477a-99f3-1a4ead7c9a28",expectedVersion:7};

describe("manual routine request journal",()=>{
  it("retains the exact retry identity after remount without crossing routines",()=>{
    const entries=new Map<string,string>();
    const storage={getItem:(key:string)=>entries.get(key)??null,setItem:(key:string,value:string)=>{entries.set(key,value);},
      removeItem:(key:string)=>{entries.delete(key);}};
    expect(rememberManualRequest(first,pending,storage)).toBe(true);
    expect(readManualRequest(second,storage)).toBeNull();
    expect(readManualRequest(first,{getItem:storage.getItem})).toEqual(pending);
    expect(rememberManualRequest(first,null,storage)).toBe(true);
    expect(readManualRequest(first,storage)).toBeNull();
  });
  it("rejects corrupt or inaccessible storage instead of silently accepting a different intent",()=>{
    expect(readManualRequest(first,{getItem:()=>JSON.stringify({...pending,expectedVersion:-1})})).toBeNull();
    expect(readManualRequest(first,{getItem:()=>{throw Error("unavailable");}})).toBeNull();
    expect(rememberManualRequest(first,pending,{setItem:()=>{throw Error("unavailable");},removeItem:()=>{}})).toBe(false);
  });
});

it("distinguishes an unreadable attempt from a clean empty journal",()=>{
  expect(inspectManualRequest(first,{getItem:()=>null})).toEqual({status:"EMPTY"});
  expect(inspectManualRequest(first,{getItem:()=>'{'})).toEqual({status:"CORRUPT"});
  expect(inspectManualRequest(first,{getItem:()=>{throw Error("temporary browser storage error");}})).toEqual({status:"UNAVAILABLE"});
  expect(inspectManualRequest(first,{getItem:()=>JSON.stringify(pending)})).toEqual({status:"PENDING",request:pending});
});
