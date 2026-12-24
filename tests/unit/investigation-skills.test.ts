import {describe,it,expect,vi} from "vitest";
import type {AuthSql} from "../../src/server/auth/postgres.js";
import {runInvestigationSkill,investigationSkillArgs,authorizeInvestigationSkill} from "../../src/server/skills/investigation-skills.js";
import {getNativeContract} from "../../src/server/skills/native-contracts.js";
import {contractIdentity} from "../../src/server/skills/native-contracts-runtime.js";

const scope={userId:"11111111-1111-4111-8111-111111111111",taskId:"22222222-2222-4222-8222-222222222222",projectId:null};
function database(owned=true,approved=false){
 const query=vi.fn(async(sql:string,params?:unknown[])=>{
   if(sql.includes("FROM tasks t"))return {rows:owned&&JSON.stringify(params)===JSON.stringify([scope.userId,scope.taskId,scope.projectId])?[{id:scope.taskId}]:[]};
   if(sql.includes("FROM skill_versions")&&approved&&params?.[1]==="find-skills"){
     const contract=getNativeContract("find-skills")!,identity=contractIdentity(contract)!;
     return {rows:[{id:"version",version:2,status:"APPROVED",content_hash:identity.sourceSha256,source_ref:identity.sourceRef,approval_ref:"approval",granted_permissions:contract.permissions}]};
   }
   if(sql.includes("FROM audit_events")&&approved)return {rows:[{id:"approval"}]};
   return {rows:[]};
 });
 return {db:{query} as AuthSql,query};
}
describe("investigation skill catalog and documents",()=>{
 it("pages actual catalog and separates reference metadata from execution",async()=>{
   const {db}=database();
   const first=await runInvestigationSkill(db,scope,{action:"list"});
   const second=await runInvestigationSkill(db,scope,{action:"list",offset:8});
   expect(first).toMatchObject({status:"AVAILABLE",total:78,nextOffset:8,executionEnabled:false});
   expect(second).toMatchObject({status:"AVAILABLE",total:78,nextOffset:16});
   if("entries" in first&&first.entries&&"entries" in second&&second.entries){
     expect(first.entries).toHaveLength(8);
     expect(first.entries.map(x=>x.id)).not.toContain(second.entries[0]!.id);
   }
 });
 it("searches normalized query and reads curated guide/checklist",async()=>{
   const {db}=database();
   const listed=await runInvestigationSkill(db,scope,{action:"list",query:"auditoria de entregavel"});
   expect(listed).toMatchObject({entries:[expect.objectContaining({id:"auditoria-de-entregavel",mode:"WORKFLOW",state:"CONDITIONAL"})]});
   expect(await runInvestigationSkill(db,scope,{action:"load",skillId:"auditoria-de-entregavel"})).toMatchObject({status:"AVAILABLE",contentKind:"AION_CURATED_GUIDE",executionEnabled:false,availableSupport:["checklist"]});
   expect(await runInvestigationSkill(db,scope,{action:"load",skillId:"auditoria-de-entregavel",document:"checklist"})).toMatchObject({checklist:expect.arrayContaining(["Verificar evidência: criterios","Verificar evidência: divergencias"])});
 });
 it("rejects foreign task/project and arbitrary support paths",async()=>{
   const {db,query}=database();
   expect(await runInvestigationSkill(db,{...scope,projectId:"33333333-3333-4333-8333-333333333333"},{action:"list"})).toEqual({status:"UNAVAILABLE"});
   query.mockClear();
   expect(await runInvestigationSkill(db,scope,{action:"load",skillId:"find-skills",document:"../../.env"})).toEqual({status:"UNAVAILABLE"});
   expect(query).not.toHaveBeenCalled();
   expect(investigationSkillArgs.safeParse({action:"load",skillId:"find-skills",repository:"evil/repo"}).success).toBe(false);
 });
 it("never loads raw source without owner approval and trusted review reader",async()=>{
   const {db}=database();
   const reader=vi.fn(async (..._args:unknown[])=>new Uint8Array([0]));
   expect(await runInvestigationSkill(db,scope,{action:"load",skillId:"find-skills",document:"source"},reader)).toMatchObject({status:"SOURCE_REVIEW_REQUIRED"});
   expect(await runInvestigationSkill(db,scope,{action:"load",skillId:"guardiao-de-segredo",document:"source"},reader)).toEqual({status:"UNAVAILABLE"});
   expect(reader).not.toHaveBeenCalled();
   const approved=database(true,true);
   expect(await runInvestigationSkill(approved.db,scope,{action:"load",skillId:"find-skills",document:"source"})).toMatchObject({status:"SOURCE_REVIEW_REQUIRED"});
   expect(await runInvestigationSkill(approved.db,scope,{action:"load",skillId:"find-skills",document:"source"},reader)).toMatchObject({status:"SOURCE_UNAVAILABLE"});
   expect(reader).toHaveBeenCalledOnce();
   expect(reader.mock.calls[0]).toEqual([expect.objectContaining({repository:"barbozafelipe2-sketch/skill",path:expect.stringMatching(/SKILL\.md$/),revision:expect.stringMatching(/^[a-f0-9]{40}$/)}),scope]);
 });
 it("revalidates receipt contents and current owner approval without reading externally",async()=>{
   const {db}=database(true,true);
   const args={action:"load",skillId:"find-skills",document:"guide"};
   const result=await runInvestigationSkill(db,scope,args);
   expect(await authorizeInvestigationSkill(db,scope,args,result)).toBe(true);
   expect(await authorizeInvestigationSkill(database(true,false).db,scope,args,result)).toBe(false);
   expect(await authorizeInvestigationSkill(database(false,true).db,scope,args,result)).toBe(false);
   expect(await authorizeInvestigationSkill(db,scope,args,{...result,status:"SOURCE_UNAVAILABLE"})).toBe(false);
   const unavailableArgs={action:"load",skillId:"find-skills",document:"source"};
   const unavailable=await runInvestigationSkill(db,scope,unavailableArgs);
   expect(unavailable).toMatchObject({status:"SOURCE_REVIEW_REQUIRED"});
   expect(await authorizeInvestigationSkill(db,scope,unavailableArgs,unavailable)).toBe(true);
 });

});
