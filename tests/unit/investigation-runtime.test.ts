import {describe,expect,it,vi} from "vitest";
import {authorizeInvestigation,resolveInvestigation,type InvestigationInvocation} from "../../src/server/chat/investigation-runtime.js";
import type {AuthPool,AuthClient} from "../../src/server/auth/identity.js";
const scope={userId:"11111111-1111-4111-8111-111111111111",taskId:"22222222-2222-4222-8222-222222222222",conversationId:"33333333-3333-4333-8333-333333333333",projectId:null,worker:"fixture-lease",taskFence:2};
type Saved={status:string;payload_hash:string;response_ref:string|null};
function fixture(){
  let live=true;
  const saved=new Map<string,Saved>();
  const query=vi.fn(async(sql:string,args:unknown[]=[])=>{
    if(/SELECT t.id FROM tasks/.test(sql))return {rows:live?[{id:scope.taskId}]:[]};
    if(/SELECT status,payload_hash,response_ref FROM api_idempotency/.test(sql))return {rows:[saved.get(String(args[2]))].filter(Boolean)};
    if(/INSERT INTO api_idempotency/.test(sql)){
      const id=String(args[2]);if(saved.has(id))throw Error("DUPLICATE");
      saved.set(id,{status:"PENDING",payload_hash:String(args[3]),response_ref:null});return {rows:[]};
    }
    if(/UPDATE api_idempotency/.test(sql)){
      const item=saved.get(String(args[2]));if(!item||item.status!=="PENDING"||item.payload_hash!==args[3])return {rows:[]};
      saved.set(String(args[2]),{...item,status:"CONFIRMED",response_ref:String(args[4])});return {rows:[{request_id:args[2]}]};
    }
    return {rows:[]};
  });
  const client={query,release:()=>{}} as unknown as AuthClient;
  const pool={query,connect:async()=>client} as unknown as AuthPool;
  return {pool,client,saved,revoke:()=>{live=false;}};
}
const a:InvestigationInvocation={planVersion:2,request:{kind:"github",args:{action:"file",path:"src/a.ts"}}};
const result={status:"OK",repo:"test/repo",commit:"a".repeat(40),action:"file",file:{status:"READ",path:"src/a.ts",lines:[{line:1,text:"fixture",truncated:false}],totalLines:1}};
describe("durable investigation stage receipts",()=>{
  it("replays immutable results, confirms notes from observed lines, never repeats duplicate calls",async()=>{
    const {pool,client}=fixture(),readExternal=vi.fn(async()=>result);
    const options={sourceHash:"a".repeat(64),skillEnabled:true,readExternal};
    const first=await resolveInvestigation(pool,scope,[a],options);
    expect(first[0]?.value).toEqual(result);
    const duplicate={...a,planVersion:3,repeatRejected:true};
    const note:InvestigationInvocation={planVersion:4,request:{kind:"memory",args:{findings:[{title:"Observed line",severity:"info",evidence:{path:"src/a.ts",firstLine:1,lastLine:1}}]}}};
    const later=await resolveInvestigation(pool,scope,[a,duplicate,note],options);
    expect(readExternal).toHaveBeenCalledTimes(1);
    expect(later[1]?.value).toMatchObject({reason:"DUPLICATE_REQUEST_NOT_REPEATED"});
    expect(later[2]?.value).toMatchObject({status:"SAVED"});
    expect(await authorizeInvestigation(client,scope,later,options.sourceHash,true)).toBe(true);
    expect(await resolveInvestigation(pool,scope,[a,duplicate,note],options)).toEqual(later);
    expect(readExternal).toHaveBeenCalledTimes(1);
  });
  it("refuses changed receipt scope and authorization before any subsequent call",async()=>{
    const {pool,client,revoke}=fixture(),readExternal=vi.fn(async()=>result);
    const options={sourceHash:"a".repeat(64),skillEnabled:true,readExternal};
    const stored=await resolveInvestigation(pool,scope,[a],options);
    await expect(resolveInvestigation(pool,scope,[a],{...options,sourceHash:"b".repeat(64)})).rejects.toThrow("INVESTIGATION_RECEIPT_CHANGED");
    revoke();
    expect(await authorizeInvestigation(client,scope,stored,options.sourceHash,true)).toBe(false);
    await expect(resolveInvestigation(pool,scope,[a],options)).rejects.toThrow("INVESTIGATION_SCOPE_CHANGED");
    expect(readExternal).toHaveBeenCalledTimes(1);
  });
});
