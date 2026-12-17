import {beforeEach, describe, expect, it, vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {openProjectArtifactContent} from "../../src/server/projects/artifact-access.js";

const {readPrivate, libraryReadEnabled}=vi.hoisted(()=>({readPrivate:vi.fn(),libraryReadEnabled:vi.fn()}));
vi.mock("../../src/server/artifacts/delivery.js",()=>({readPrivate}));
vi.mock("../../src/server/artifacts/flags.js",()=>({libraryReadEnabled}));

const input={projectId:"project",artifactId:"artifact"};
const sha256="a".repeat(64);
function pool(active=true){
  return {query:vi.fn().mockResolvedValueOnce({rows:active?[{id:input.projectId}]:[]}).mockResolvedValueOnce({rows:[{
    id:input.artifactId,display_name:"Notes",kind:"F07:json:"+sha256,status:"READY",version_no:1,
    sha256,byte_size:"7",mime_type:"application/json",upload_id:null,
  }]})} as unknown as AuthPool;
}
beforeEach(()=>{
  vi.resetAllMocks();
  libraryReadEnabled.mockReturnValue(true);
  readPrivate.mockResolvedValue({entry:{kind:"json",mime:"application/json",sha256},bytes:Buffer.from('{"a":1}')});
});

describe("generated artifact recovery through project context",()=>{
  it("opens a verified artifact in its project without upload plumbing",async()=>{
    const db=pool();
    const uploads=vi.fn(()=>null);
    const content=await openProjectArtifactContent(db,uploads,"owner",input);
    expect(uploads).not.toHaveBeenCalled();
    expect(readPrivate).toHaveBeenCalledWith(db,"owner",input.artifactId,input.projectId);
    expect(content).toMatchObject({mime:"application/json",extension:".json"});
    expect(await new Response(content.stream).text()).toBe('{"a":1}');
  });
  it("does not read bytes without active project access or capability",async()=>{
    await expect(openProjectArtifactContent(pool(false),()=>null,"owner",input)).rejects.toMatchObject({status:404});
    libraryReadEnabled.mockReturnValue(false);
    await expect(openProjectArtifactContent(pool(),()=>null,"owner",input)).rejects.toMatchObject({status:409});
    expect(readPrivate).not.toHaveBeenCalled();
  });
  it("denies a different digest than the one pinned by the project lookup",async()=>{
    readPrivate.mockResolvedValue({entry:{sha256:"b".repeat(64)},bytes:Buffer.from("{}")});
    await expect(openProjectArtifactContent(pool(),()=>null,"owner",input)).rejects.toMatchObject({status:404});
  });
});
