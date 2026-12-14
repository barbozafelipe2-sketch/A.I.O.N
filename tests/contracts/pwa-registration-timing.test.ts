import {afterEach, describe, expect, it, vi} from "vitest";

afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();vi.resetModules();});
async function fixture(readyState:DocumentReadyState){
  vi.stubEnv("PROD",true);
  const page=new EventTarget();
  const worker=new EventTarget();
  const registration=Object.assign(new EventTarget(),{waiting:null});
  const register=vi.fn().mockResolvedValue(registration);
  vi.stubGlobal("window",page);
  vi.stubGlobal("document",{readyState});
  vi.stubGlobal("navigator",{serviceWorker:Object.assign(worker,{register,controller:null})});
  const mod=await import("../../src/features/pwa/register-service-worker.js");
  return {page,register,start:mod.registerServiceWorker};
}
describe("PWA registration timing",()=>{
  it("registers immediately and only once if the page already loaded",async()=>{
    const f=await fixture("complete");
    f.start();f.start();
    f.page.dispatchEvent(new Event("load"));
    expect(f.register).toHaveBeenCalledExactlyOnceWith("/sw.js");
  });
  it("waits for load once when startup happens early",async()=>{
    const f=await fixture("loading");
    f.start();f.start();
    expect(f.register).not.toHaveBeenCalled();
    f.page.dispatchEvent(new Event("load"));
    f.page.dispatchEvent(new Event("load"));
    expect(f.register).toHaveBeenCalledExactlyOnceWith("/sw.js");
  });
});
