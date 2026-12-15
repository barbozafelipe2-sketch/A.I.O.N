import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {describe,expect,it} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {projectRepository} from "../../src/server/projects/repository.js";
import {readProjectArtifactMetadata} from "../../src/server/projects/artifact-metadata.js";

const enabled=process.env.AION_AUTH_DB_TEST==="1";
const uri="postgres://postgres:ci-password@localhost:5432/aion_ci";
if(enabled&&process.env.DATABASE_URL!==uri)throw Error("DISPOSABLE_DB_REQUIRED");
type Pool=AuthPool&{end():Promise<void>};
const {Pool:Pg}=createRequire(import.meta.url)("pg") as {Pool:new(x:{connectionString:string})=>Pool};

describe.runIf(enabled)("project artifact metadata",()=>{
  it("returns only metadata for an explicitly bound artifact and its current ready version",async()=>{
    const db=new Pg({connectionString:uri}),owner=randomUUID(),other=randomUUID();
    try{
      for(const id of [owner,other])await db.query("INSERT INTO users(id,google_issuer,google_sub,display_name,status) VALUES($1,'fixture',$2,'Artifact fixture','ACTIVE')",[id,id]);
      const repo=projectRepository(db,owner),project=(await repo.create({name:"Project A",slug:"alpha"}))!;
      const sibling=(await repo.create({name:"Project B",slug:"beta"}))!;
      const seed=async(projectId:string|null)=>{
        const id=randomUUID(),version=randomUUID();
        await db.query("INSERT INTO artifacts(id,user_id,project_id,kind,display_name,status) VALUES($1,$2,$3,'CHAT_INPUT','Synthetic file','READY')",[id,owner,projectId]);
        await db.query("INSERT INTO artifact_versions(id,user_id,artifact_id,version_no,storage_key,sha256,byte_size,mime_type,status) VALUES($1,$2,$3,1,$4,$5,1,'text/plain','READY')",[version,owner,id,version,"a".repeat(64)]);
        await db.query("UPDATE artifacts SET current_version_id=$2 WHERE id=$1",[id,version]);
        return {id,version};
      };
      const asset=await seed(project.id),unlinked=await seed(null),neighbor=await seed(sibling.id);
      const read=(artifactId=asset.id,userId=owner)=>readProjectArtifactMetadata(db,userId,{projectId:project.id,artifactId});
      const expected={artifactId:asset.id,kind:"CHAT_INPUT",displayName:"Synthetic file",version:1,versionId:asset.version,sha256:"a".repeat(64),mimeType:"text/plain"};
      expect(await read()).toEqual(expected);
      expect(await read(asset.id,other)).toBeNull();
      expect(await read(unlinked.id)).toBeNull();
      expect(await read(neighbor.id)).toBeNull();
      await db.query("UPDATE artifact_versions SET status='QUARANTINED' WHERE id=$1",[asset.version]);
      expect(await read()).toBeNull();
      await db.query("UPDATE artifact_versions SET status='READY' WHERE id=$1",[asset.version]);
      await db.query("UPDATE artifacts SET status='QUARANTINED' WHERE id=$1",[asset.id]);
      expect(await read()).toBeNull();
      await db.query("UPDATE artifacts SET status='READY' WHERE id=$1",[asset.id]);
      expect(await read()).toEqual(expected);
      await repo.patch(project.id,{expectedVersion:1,fields:{status:"ARCHIVED"}});
      expect(await read()).toBeNull();
    }finally{await db.end();}
  });
});
