import {describe,expect,it} from "vitest";
import {githubMainProposalInstructions,mainCommitProposal,parseMainCommitProposal} from "../../src/shared/contracts/github-main-chat.js";

const proposal={repository:"example/project",expectedHead:"a".repeat(40),message:"Improve copy",
  edits:[{path:"src/landing.ts",text:"export const title = 'Hello';"}]};
const fence=(input:unknown)=>"\x60\x60\x60aion-commit\n"+JSON.stringify(input)+"\n\x60\x60\x60";
describe("GitHub commit proposals in chat",()=>{
  it("offers the existing direct commit contract without delegating to the Agent Runner or treating a partial file as writable source",()=>{
    expect(githubMainProposalInstructions).toContain("without Agent Runner");
    expect(githubMainProposalInstructions).toContain("mode=EXACT_FILE");
    expect(githubMainProposalInstructions).toContain("full=true");
    expect(githubMainProposalInstructions).toContain("partial excerpt");
    expect(githubMainProposalInstructions).toContain("owner reviews before/after");
    expect(parseMainCommitProposal(fence(proposal))).toEqual(proposal);
  });
  it("recognizes a single complete explicit proposal, not ordinary text or ambiguities",()=>{
    expect(parseMainCommitProposal("Proposta:\n"+fence(proposal))).toEqual(proposal);
    expect(parseMainCommitProposal(JSON.stringify(proposal))).toBeNull();
    expect(parseMainCommitProposal(fence(proposal)+"\n"+fence(proposal))).toBeNull();
    expect(parseMainCommitProposal(fence({...proposal,expectedHead:"main"}))).toBeNull();
    expect(parseMainCommitProposal(fence({...proposal,approved:true}))).toBeNull();
  });
  it("rejects duplicate files and prevents paths outside ordinary reviewed text files",()=>{
    for(const path of ["../foo.ts",".github/workflows/build.ts","src/.env","src/key.pem","node_modules/dep/index.js"]){
      expect(mainCommitProposal.safeParse({...proposal,edits:[{path,text:"changed"}]}).success).toBe(false);
    }
    expect(mainCommitProposal.safeParse({...proposal,edits:[...proposal.edits,{path:"SRC/LANDING.TS",text:"duplicate"}]}).success).toBe(false);
  });
});
