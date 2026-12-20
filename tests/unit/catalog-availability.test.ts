import {describe,expect,it} from "vitest";
import {artifactFeatureEnabled,artifactLibraryReadRoute,libraryEnabled,libraryReadEnabled,exportEnabled,productionQueueEnabled,localStructuredArtifact,manualArtifactRoute} from "../../src/server/artifacts/flags.js";
import {nativeSkillCommandEnabled,nativeSkillRouteEnabled} from "../../src/server/skills/catalog-flags.js";

describe("manual catalogs are independent of execution",()=>{
  it("defaults to library reads without arming artifact exports or background production",()=>{
    expect(libraryReadEnabled({},"24.0.0")).toBe(true);
    expect(libraryReadEnabled({},"22.0.0")).toBe(false);
    expect(libraryReadEnabled({AION_F07_ARTIFACTS_ENABLED:"0"},"24.0.0")).toBe(false);
    expect(libraryReadEnabled({AION_F04_PILOT_SITE_ID:"fixture"},"24.0.0")).toBe(false);
    expect(libraryReadEnabled({SITE_NAME:"aion-f04-pilot"},"24.0.0")).toBe(false);
  });
  it("allows implemented artifact features in production on the supported runtime",()=>{
    expect(artifactFeatureEnabled({APP_ENV:"production"},"24.0.0")).toBe(true);
    expect(artifactFeatureEnabled({APP_ENV:"production",AION_F07_ARTIFACTS_ENABLED:"0"},"24.0.0")).toBe(false);
    expect(artifactFeatureEnabled({APP_ENV:"production",SITE_NAME:"aion-f04-pilot"},"24.0.0")).toBe(false);
    expect(artifactFeatureEnabled({APP_ENV:"production"},"22.0.0")).toBe(false);
    expect(artifactFeatureEnabled({APP_ENV:"staging"},"24.0.0")).toBe(false);
  });
  it("keeps catalog-only routing away from uploads, queued exports and paid jobs",()=>{
    const file="/api/v1/artifacts/11111111-2222-4333-8444-555555555555";
    expect(artifactLibraryReadRoute("GET","/api/v1/artifacts")).toBe(true);
    for(const tail of ["","/download","/text","/preview"])expect(artifactLibraryReadRoute("GET",file+tail)).toBe(true);
    for(const path of ["/api/v1/artifacts/chat/message/docx","/api/v1/artifacts/jobs",file+"/content"])
      expect(artifactLibraryReadRoute("GET",path)).toBe(false);
    for(const method of ["POST","PUT","DELETE","HEAD"])expect(artifactLibraryReadRoute(method,"/api/v1/artifacts")).toBe(false);
  });
  it("does not arm artifact workers or sensitive skills by omitting their switches",()=>{
    const prior=process.env.AION_F07_ARTIFACTS_ENABLED;
    try{
      delete process.env.AION_F07_ARTIFACTS_ENABLED;
      expect(libraryEnabled()).toBe(false);
      expect(exportEnabled()).toBe(false);
      expect(productionQueueEnabled()).toBe(false);
    }finally{
      if(prior===undefined)delete process.env.AION_F07_ARTIFACTS_ENABLED;
      else process.env.AION_F07_ARTIFACTS_ENABLED=prior;
    }
    expect(nativeSkillRouteEnabled("GET",false,{})).toBe(true);
    expect(nativeSkillRouteEnabled("GET",true,{})).toBe(false);
    expect(nativeSkillRouteEnabled("POST",false,{})).toBe(true);
    expect(nativeSkillRouteEnabled("POST",true,{})).toBe(false);
    expect(nativeSkillCommandEnabled("ancora",{})).toBe(true);
    expect(nativeSkillCommandEnabled("guardiao-de-segredo",{})).toBe(false);
    expect(nativeSkillCommandEnabled("ancora",{AION_NATIVE_SKILLS_ENABLED:"0"})).toBe(false);
    expect(nativeSkillRouteEnabled("GET",false,{AION_NATIVE_SKILLS_ENABLED:"0"})).toBe(false);
    expect(nativeSkillRouteEnabled("POST",false,{AION_NATIVE_SKILLS_ENABLED:"1"})).toBe(true);
  });
  it("only offers on-demand deterministic JSON and CSV by default",()=>{
    expect(manualArtifactRoute("POST","/api/v1/artifacts")).toBe(true);
    for(const path of ["/api/v1/artifacts/jobs","/api/v1/artifacts/chat/id/json"])
      expect(manualArtifactRoute("POST",path)).toBe(false);
    for(const kind of ["json","csv"])expect(localStructuredArtifact({source:"generate",kind})).toBe(true);
    for(const kind of ["pdf","docx","pptx","xlsx","png"])
      expect(localStructuredArtifact({source:"generate",kind})).toBe(false);
    expect(localStructuredArtifact({source:"upload",kind:"json"})).toBe(false);
  });

});
