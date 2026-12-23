import {createHash} from "node:crypto";
import {fileLimit} from "../../src/server/files/codec.js";
import {describe, expect, it, vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {createArtifactOriginalReader} from "../../src/server/media/gateway-image.js";
import {privateObjectKey} from "../../src/server/storage/private-object-store.js";

const owner="11111111-1111-4111-8111-111111111111", artifact="22222222-2222-4222-8222-222222222222";
const project="33333333-3333-4333-8333-333333333333", digest="a".repeat(64);
const scope={userId:owner,objectId:artifact,partNo:1};
const original={id:"v",artifact_id:artifact,upload_id:null,total_parts:null,bytes:"3",storage_key:privateObjectKey(scope,digest)};
const bytes=new Uint8Array([3,5,8]);
describe("image-original scope",()=>{
  it("binds owner, digest, current whole image, and active project before and after reading",async()=>{
    const query=vi.fn().mockResolvedValue({rows:[original]});
    const read=vi.fn().mockResolvedValue(bytes);
    const open=createArtifactOriginalReader({query} as unknown as AuthPool,{read},project);
    expect(await open(owner,digest)).toEqual(bytes);
    expect(query).toHaveBeenCalledTimes(2);
    for(const [sql,params] of query.mock.calls){
      expect(params).toEqual([owner,digest,project,fileLimit]);
      expect(sql).toContain("a.project_id IS NOT DISTINCT FROM $3::uuid");
      expect(sql).toContain("project.status='ACTIVE'");
      expect(sql).toContain("u.total_parts BETWEEN 1 AND 256");
      expect(sql).toContain("part.sha256=v.sha256");
    }
    expect(read).toHaveBeenCalledWith(scope,digest);
  });
  it("keeps account lookup separate and discards an original whose scope/version changed",async()=>{
    const query=vi.fn().mockResolvedValueOnce({rows:[original]}).mockResolvedValueOnce({rows:[]});
    const read=vi.fn().mockResolvedValue(bytes);
    const open=createArtifactOriginalReader({query} as unknown as AuthPool,{read});
    expect(await open(owner,digest)).toEqual(new Uint8Array());
    expect(query.mock.calls[0]?.[1]).toEqual([owner,digest,null,fileLimit]);
  });
  it("never reads a private object when the scoped lookup cannot find it",async()=>{
    const query=vi.fn().mockResolvedValue({rows:[]});
    const read=vi.fn();
    const open=createArtifactOriginalReader({query} as unknown as AuthPool,{read},project);
    expect(await open(owner,digest)).toEqual(new Uint8Array());
    expect(read).not.toHaveBeenCalled();
  });
});

describe("multipart image originals",()=>{
  const uploadId="44444444-4444-4444-8444-444444444444";
  const chunks=[Buffer.from("first"),Buffer.from("second")];
  const image=Buffer.concat(chunks);
  const hash=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
  const manifest={id:"v",artifact_id:artifact,upload_id:uploadId,total_parts:2,bytes:String(image.length),storage_key:"manifest:"+uploadId};
  const parts=chunks.map((bytes,i)=>({part_no:i+1,sha256:hash(bytes),byte_size:String(bytes.length),
    storage_key:privateObjectKey({userId:owner,objectId:uploadId,partNo:i+1},hash(bytes))}));
  it("assembles and verifies all immutable parts in the owner scope, then rechecks the current version",async()=>{
    const query=vi.fn().mockResolvedValueOnce({rows:[manifest]}).mockResolvedValueOnce({rows:parts}).mockResolvedValueOnce({rows:[manifest]});
    const read=vi.fn().mockResolvedValueOnce(chunks[0]).mockResolvedValueOnce(chunks[1]);
    const open=createArtifactOriginalReader({query} as unknown as AuthPool,{read},project);
    expect(await open(owner,hash(image))).toEqual(image);
    expect(query.mock.calls[1]?.[1]).toEqual([owner,uploadId]);
    expect(read).toHaveBeenCalledWith({userId:owner,objectId:uploadId,partNo:1},parts[0]!.sha256);
    expect(read).toHaveBeenCalledWith({userId:owner,objectId:uploadId,partNo:2},parts[1]!.sha256);
    expect(query).toHaveBeenCalledTimes(3);
  });
  it("rejects malformed manifests, mismatched bytes, and changed current versions",async()=>{
    for(const [manifestParts,data,current] of [
      [[parts[0]!,{...parts[1]!,storage_key:"foreign"}],chunks,manifest],
      [parts,[chunks[0]!,Buffer.from("wrong!")],manifest],
      [parts,chunks,{...manifest,id:"changed"}],
    ] as const){
      const query=vi.fn().mockResolvedValueOnce({rows:[manifest]}).mockResolvedValueOnce({rows:manifestParts}).mockResolvedValueOnce({rows:[current]});
      const read=vi.fn().mockResolvedValueOnce(data[0]).mockResolvedValueOnce(data[1]);
      expect(await createArtifactOriginalReader({query} as unknown as AuthPool,{read},project)(owner,hash(image))).toEqual(new Uint8Array());
    }
  });
});
