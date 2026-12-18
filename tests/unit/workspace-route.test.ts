import {describe,expect,it} from "vitest";
import {workspaceLoginHref,workspacePage,workspacePaths} from "../../src/features/navigation/workspace-route.js";
describe("restorable top-level workspace pages",()=>{
  it.each(Object.entries(workspacePaths))("restores %s from its URL",(page,pathname)=>{
    expect(workspacePage({pathname,search:""})).toBe(page);
    expect(workspacePage({pathname:pathname+"/",search:""})).toBe(page);
  });
  it("preserves the existing GitHub callback and refuses unsupported detail paths",()=>{
    expect(workspacePage({pathname:"/",search:"?github=connected"})).toBe("settings");
    expect(workspacePage({pathname:"/projects/unverified-id",search:""})).toBe("chat");
    expect(workspacePage({pathname:"/chat/unverified-id",search:""})).toBe("chat");
  });
  it("returns to an allowlisted workspace after Google OAuth",()=>{
    expect(workspaceLoginHref({pathname:"/missions"})).toBe("/api/auth/google/start?return=%2Fmissions");
    expect(workspaceLoginHref({pathname:"//untrusted.example"})).toBe("/api/auth/google/start");
  });
});
