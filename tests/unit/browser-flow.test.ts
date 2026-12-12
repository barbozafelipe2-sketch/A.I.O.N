import { describe, expect, it } from "vitest";
import { safeReturnPath, matchesOidcState, oidcStateCookie } from "../../src/server/auth/browser-flow.js";
describe("OIDC browser binding",()=>{
  it("rejects foreign origins, backslashes and normalized protocol-relative paths",()=>{
    for(const p of ["//evil.test","/\\evil.test","https://evil.test","/\n/evil.test","/a/..//evil.test"]) expect(safeReturnPath(p,"https://aion.test")).toBe("/");
    expect(safeReturnPath("/projects?q=1","https://aion.test")).toBe("/projects?q=1");
  });
  it("requires the state from the browser that initiated login",()=>{
    const value=oidcStateCookie("state").split(";")[0]!;
    expect(matchesOidcState(value,"state")).toBe(true);
    expect(matchesOidcState(value,"other")).toBe(false);
    expect(matchesOidcState(null,"state")).toBe(false);
    expect(matchesOidcState(value+"; "+value,"state")).toBe(false);
    expect(value).not.toContain("=state");
  });
});
