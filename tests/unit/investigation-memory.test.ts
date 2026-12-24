import {describe,it,expect} from "vitest";
import {buildInvestigationCoverage,recordInvestigationMemory,investigationContext,type InvestigationReceipt} from "../../src/server/chat/investigation-memory.js";
const commit="a".repeat(40);
const repo={status:"OK",repo:"owner/project",commit,treeTruncated:false};
const receipt=(value:unknown):InvestigationReceipt=>({kind:"github",value});
const read=(firstLine:number,lines:{line:number;text:string;truncated:boolean}[])=>receipt({...repo,action:"file",file:{status:"READ",path:"src/code.ts",firstLine,lastLine:lines.at(-1)?.line,totalLines:3,lines}});
const note={findings:[{title:"Potential missing check",severity:"high",evidence:{path:"src/code.ts",firstLine:1,lastLine:2}}],nextSteps:["Read the third line"]};
describe("durable investigation working notes and evidence coverage",()=>{
  it("does not equate metadata or search review with reading files",()=>{
    const report=buildInvestigationCoverage([
      receipt({...repo,action:"info",visibleFiles:8,excludedEntries:2}),
      receipt({...repo,action:"tree",offset:0,total:8,nextOffset:1,files:[{path:"src/code.ts"}]}),
      receipt({...repo,action:"search",query:"auth",offset:0,total:3,nextOffset:null,reviewed:["src/code.ts"],matches:[],skipped:[],matchLimitReached:false}),
    ]).repositories[0]!;
    expect(report.completeContentFiles).toBe(0);expect(report.unreviewedVisibleFiles).toBe(8);
    expect(report.status).toBe("PARTIAL_EVIDENCE_ONLY");
    expect(recordInvestigationMemory(note,[receipt({...repo,action:"tree",files:[{path:"src/code.ts"}]})]).status).toBe("REJECTED");
  });
  it("combines individually returned lines but not truncated fragments",()=>{
    const one=read(1,[{line:1,text:"one",truncated:false}]);
    const two=read(2,[{line:2,text:"two",truncated:false},{line:3,text:"fragment",truncated:true}]);
    expect(recordInvestigationMemory(note,[one,two]).status).toBe("SAVED");
    expect(recordInvestigationMemory({findings:[{...note.findings[0],evidence:{path:"src/code.ts",firstLine:1,lastLine:3}}]},[one,two]).status).toBe("REJECTED");
    const before=buildInvestigationCoverage([one,two]).repositories[0]!;
    expect(before.files[0]!.observedRanges).toEqual([[1,2]]);
    expect(before.completeContentFiles).toBe(0);
    const three=read(3,[{line:3,text:"third complete",truncated:false}]);
    expect(buildInvestigationCoverage([one,two,three]).repositories[0]!.completeContentFiles).toBe(1);
  });
  it("does not use arbitrary model notes as source proof or merge commits",()=>{
    const one=read(1,[{line:1,text:"one",truncated:false}]);
    const other=receipt({...repo,commit:"b".repeat(40),action:"file",file:{status:"READ",path:"src/code.ts",totalLines:3,lines:[{line:2,text:"two",truncated:false}]}});
    const model:InvestigationReceipt={kind:"memory",value:{status:"SAVED",note,repo,action:"file",file:{status:"READ",path:"src/code.ts",lines:[{line:2,text:"invented",truncated:false}]}}};
    expect(recordInvestigationMemory(note,[one,other,model]).status).toBe("REJECTED");
    expect(buildInvestigationCoverage([one,other,model]).repositories).toHaveLength(2);
  });
  it("keeps rolling context valid under bounded bytes without reporting completeness",()=>{
    const receipts:InvestigationReceipt[]=Array.from({length:38},(_,i)=>receipt({...repo,action:"file",
      file:{status:"READ",path:"src/"+i+".ts",totalLines:3,lines:[{line:1,text:"é".repeat(1000),truncated:false}]}}));
    const raw=investigationContext(receipts,2300);
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(2300);
    const parsed=JSON.parse(raw);
    expect(parsed.status).toBe("PARTIAL_EVIDENCE_ONLY");expect(parsed.receiptCount).toBe(38);
    expect(parsed.detailsTruncated).toBe(true);
    expect(parsed.repositories[0].observedContentFiles).toBe(38);
  });
  it("counts only successful observed pages and distinct skill documents",()=>{
    const report=buildInvestigationCoverage([
      {kind:"web",value:{url:"https://example.org",status:"READ",excerpt:"real body",coverage:"EXCERPT_ONLY"}},
      {kind:"web",value:{url:"https://example.invalid",status:"LOGIN_REQUIRED"}},
      {kind:"web",value:{url:"https://example.org",status:"ALREADY_READ"}},
      {kind:"skill",value:{status:"AVAILABLE",entries:[{id:"metadata-only"}]}},
      {kind:"skill",value:{status:"AVAILABLE",document:"guide",id:"skill-a"}},
    ]);
    expect(report.web.map(p=>p.status)).toEqual(["READ","LOGIN_REQUIRED"]);expect(report.webFailures).toBe(1);
    expect(report.loadedSkillIds).toEqual(["skill-a"]);
  });
});
