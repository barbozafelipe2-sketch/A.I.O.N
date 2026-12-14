import {describe, expect, it, vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {createArtifactOriginalReader} from "../../src/server/media/gateway-image.js";
import {privateObjectKey} from "../../src/server/storage/private-object-store.js";

const owner="11111111-1111-4111-8111-111111111111", artifact="22222222-2222-4222-8222-222222222222";
const project="33333333-3333-4333-8333-333333333333", digest="a".repeat(64);
const scope={userId:owner,objectId:artifact,partNo:1};
const original={id:"v",artifact_id:artifact,upload_id:null,storage_key:privateObjectKey(scope,digest)};
const bytes=new Uint8Array([3,5,8]);
describe("image-original scope",()=>{
  it("binds owner, digest, current whole image, and active project before and after reading",async()=>{
    const query=vi.fn().mockResolvedValue({rows:[original]});
    const read=vi.fn().mockResolvedValue(bytes);
    const open=createArtifactOriginalReader({query} as unknown as AuthPool,{read},project);
    expect(await open(owner,digest)).toEqual(bytes);
    expect(query).toHaveBeenCalledTimes(2);
    for(const [sql,params] of query.mock.calls){
      expect(params).toEqual([owner,digest,project]);
      expect(sql).toContain("a.project_id IS NOT DISTINCT FROM $3::uuid");
      expect(sql).toContain("project.status='ACTIVE'");
      expect(sql).toContain("u.total_parts=1");
      expect(sql).toContain("part.sha256=v.sha256");
    }
    expect(read).toHaveBeenCalledWith(scope,digest);
  });
  it("keeps account lookup separate and discards an original whose scope/version changed",async()=>{
    const query=vi.fn().mockResolvedValueOnce({rows:[original]}).mockResolvedValueOnce({rows:[]});
    const read=vi.fn().mockResolvedValue(bytes);
    const open=createArtifactOriginalReader({query} as unknown as AuthPool,{read});
    expect(await open(owner,digest)).toEqual(new Uint8Array());
    expect(query.mock.calls[0]?.[1]).toEqual([owner,digest,null]);
  });
  it("never reads a private object when the scoped lookup cannot find it",async()=>{
    const query=vi.fn().mockResolvedValue({rows:[]});
    const read=vi.fn();
    const open=createArtifactOriginalReader({query} as unknown as AuthPool,{read},project);
    expect(await open(owner,digest)).toEqual(new Uint8Array());
    expect(read).not.toHaveBeenCalled();
  });
});
