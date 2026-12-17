import {describe,expect,it} from "vitest";
import {projectsEnabled,projectSurfaceEnabled} from "../../src/server/projects/capabilities.js";
import {projectChatEnabled} from "../../src/server/chat/project-execution.js";

describe("authenticated project capability defaults",()=>{
  it("makes manual project surfaces available without enabling paid chat",()=>{
    expect(projectsEnabled({})).toBe(true);
    for(const surface of ["history","memory","context"] as const)
      expect(projectSurfaceEnabled(surface,{})).toBe(true);
    expect(projectChatEnabled({})).toBe(false);
  });
  it("honors an explicit project opt-out across all surfaces, including paid chat",()=>{
    const env={AION_PROJECTS_ENABLED:"0",AION_PROJECT_CHAT_EXECUTION_ENABLED:"1",AION_PROJECT_HISTORY_ENABLED:"1"};
    expect(projectsEnabled(env)).toBe(false);
    for(const surface of ["history","memory","context"] as const)
      expect(projectSurfaceEnabled(surface,env)).toBe(false);
    expect(projectChatEnabled(env)).toBe(false);
  });
  it("honors individual opt-outs and fails closed on invalid configured switches",()=>{
    const env={AION_PROJECT_HISTORY_ENABLED:"0",AION_PROJECT_MEMORY_ENABLED:"maybe"};
    expect(projectSurfaceEnabled("history",env)).toBe(false);
    expect(projectSurfaceEnabled("memory",env)).toBe(false);
    expect(projectSurfaceEnabled("context",env)).toBe(true);
    expect(projectsEnabled({AION_PROJECTS_ENABLED:"maybe"})).toBe(false);
  });
  it("keeps explicit execution eligibility independent of a manual surface",()=>{
    expect(projectChatEnabled({AION_PROJECT_CHAT_EXECUTION_ENABLED:"1"})).toBe(true);
    expect(projectChatEnabled({AION_PROJECT_CHAT_EXECUTION_ENABLED:"0"})).toBe(false);
  });
});
