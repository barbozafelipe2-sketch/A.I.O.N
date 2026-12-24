import {describe,it,expect} from "vitest";
import {chooseResearchPage,chooseResearchPages} from "../../src/server/chat/research-intent.js";
import {searchStatus} from "../../src/server/chat/history.js";

const source={url:"https://www.amazon.com/"};
describe("public research routes by evidence need",()=>{
  it("inspects the actual page when that is the intent, even when search already has facts",()=>{
    expect(chooseResearchPage([source],"INSPECT_PAGE",{summary:true,hasExcerpts:true},[])).toEqual({
      url:source.url,trigger:"PAGE_REQUESTED",
    });
  });
  it("follows a source for details only when search is insufficient",()=>{
    const local={url:"https://example-merchant.com/hours"};
    expect(chooseResearchPage([local],"VERIFY_DETAILS",{summary:false,hasExcerpts:true},[])).toEqual({
      url:local.url,trigger:"SEARCH_INSUFFICIENT",
    });
    expect(chooseResearchPage([local],"VERIFY_DETAILS",{summary:true,hasExcerpts:true},[])).toBeNull();
    expect(chooseResearchPage([local],undefined,{summary:false,hasExcerpts:false},[])).toBeNull();
    expect(chooseResearchPage([local],undefined,{summary:false,hasExcerpts:false},["example-merchant.com"])?.url).toBe(local.url);
  });
  it("does not infer a source for a failed search or accept unsafe URLs",()=>{
    expect(chooseResearchPage([],"INSPECT_PAGE",{summary:false,hasExcerpts:false},[])).toBeNull();
    expect(chooseResearchPage([{url:"http://127.0.0.1"},{url:"https://secret.internal"},{url:"https://www.amazon.com/?q=one"}],
      "INSPECT_PAGE",{summary:false,hasExcerpts:false},[])).toBeNull();
  });
  it("prioritizes several actual distinct sources rather than stopping at the first",()=>{
    const sources=["https://example-clinic.com/one","https://example-clinic.com/two",
      "https://example-clinic.com/three","https://other-clinic.com/office","https://third-clinic.com/primary",
      "https://127.0.0.1/","https://example-private.internal/"].map(url=>({url}));
    expect(chooseResearchPages(sources,"LOCATE_PLACES",{summary:false,hasExcerpts:false},[])).toEqual([
      sources[0]!.url,sources[3]!.url,sources[4]!.url,sources[1]!.url
    ]);
    expect(chooseResearchPages(sources,"INSPECT_PAGE",{summary:false,hasExcerpts:false},[])).toEqual([sources[0]!.url]);
  });
  it("reports why navigation began without claiming missing verification",()=>{
    expect(searchStatus("SEARCH_INSUFFICIENT",null,"RUNNING")).toContain("conferindo no navegador");
    expect(searchStatus("PAGE_REQUESTED",null,"RUNNING")).toContain("conferir a página atual");
  });
});
