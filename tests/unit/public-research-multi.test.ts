import {describe,expect,it,vi} from "vitest";
import {readResearchSources} from "../../src/server/integrations/public-page/browser.js";

const a="https://clinic-one.com/doctors";
const a2="https://clinic-one.com/other";
const b="https://clinic-two.com/locations";
const c="https://clinic-three.com/directory";
const query="Primary care North Miami";
const page=(url:string,excerpt:string)=>({url,excerpt,mediaType:"text/html" as const,coverage:"EXTRACTED_TEXT" as const});
const env={AION_BROWSER_ENDPOINT:"https://renderer.example.net",AION_BROWSER_TOKEN:"fixture"};
const goal={kind:"LOCATE_PLACES" as const,query,locality:"North Miami"};

describe("multi-source public research",()=>{
  it("preserves denied and successful sources, does not retry denied hosts, and finds actual local details",async()=>{
    const read=vi.fn(async(url:string)=>{
      if(url===a)throw Error("PUBLIC_PAGE_ACCESS_RESTRICTED");
      if(url===b)return page(url,"North Miami clinic 123 Ocean Avenue 305-555-0100");
      return page(url,"Another public clinic at 456 Palm Avenue");
    });
    const render=vi.fn(async()=>({status:"UNAVAILABLE" as const}));
    const result=await readResearchSources([a,a2,b,c],env,query,goal,read,render);
    expect(result.pages.map(p=>[p.url,p.status])).toEqual([[a,"BROWSER_ACCESS_RESTRICTED"],[a2,"SKIPPED_SAME_HOST"],[b,"READ"],[c,"READ"]]);
    expect(result.pages[2]?.excerpt).toContain("123 Ocean Avenue");
    expect(read).toHaveBeenCalledTimes(3);
    expect(read).not.toHaveBeenCalledWith(a2,query);
    expect(render).not.toHaveBeenCalled();
  });
  it("uses at most one rendering session on an eligible dynamic source when no useful static result exists",async()=>{
    const read=vi.fn(async(url:string)=>{
      if(url===a)throw Error("PUBLIC_PAGE_ACCESS_RESTRICTED");
      if(url===b)throw Error("PUBLIC_PAGE_NO_USABLE_TEXT");
      return page(url,"Loading...");
    });
    const render=vi.fn(async()=>({url:b,excerpt:"Observed actual directory",coverage:"RENDERED_EXCERPT" as const,checkedAt:new Date().toISOString()}));
    const result=await readResearchSources([a,b,c],env,query,goal,read,render);
    expect(render).toHaveBeenCalledExactlyOnceWith(b,env,undefined,goal);
    expect(result.rendered).toMatchObject({url:b,excerpt:"Observed actual directory"});
  });
  it("does not invent candidates or reach private destinations",async()=>{
    const read=vi.fn(async(url:string)=>page(url,"Observed public text"));
    const render=vi.fn(async()=>({status:"UNAVAILABLE" as const}));
    const result=await readResearchSources(["http://127.0.0.1","https://hidden.internal",b,b],env,query,undefined,read,render);
    expect(result.pages).toMatchObject([{url:b,status:"READ"}]);
    expect(read).toHaveBeenCalledExactlyOnceWith(b,query);
    expect(render).not.toHaveBeenCalled();
  });
});
