import {describe,expect,it,vi} from "vitest";
import type {AuthPool} from "../../src/server/auth/identity.js";
import {missionDraftHash,readMissionArtifactDraft} from "../../src/server/missions/artifact-draft-source.js";
const scope={user_id:"owner",id:"mission",project_id:"project"};
const value=Array.from({length:90},()=> "á".repeat(700));
const text=JSON.stringify(value);
const source={childId:"child",messageId:"message",bytes:Buffer.byteLength(text),sha256:missionDraftHash(text)};
function pool(parts:string[]){
 const query=vi.fn().mockResolvedValueOnce({rows:[{id:source.messageId}]})
  .mockResolvedValueOnce({rows:parts.map((p,i)=>({segment_no:i+1,content_text:p,sha256:missionDraftHash(p)}))});
 return {query,db:{query} as unknown as AuthPool};
}
describe("mission artifact draft provenance",()=>{
 it("recovers the exact draft across segments without copying it into the prepared step",async()=>{
  expect(source.bytes).toBeGreaterThan(100_000);
  const {db,query}=pool([text.slice(0,29000),text.slice(29000)]);
  expect(await readMissionArtifactDraft(db,scope,source)).toEqual(value);
  expect(query.mock.calls[0]?.[1]).toEqual(["owner","child","mission","message","project"]);
 });
 it("fails closed when even self-consistent segments differ from the pinned draft",async()=>{
  const {db}=pool([text.replace("á","é")]);
  await expect(readMissionArtifactDraft(db,scope,source)).rejects.toThrow("MISSION_ARTIFACT_DRAFT_INTEGRITY");
 });
});
