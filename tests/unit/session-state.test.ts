import { describe, expect, it } from "vitest";
import { readSession } from "../../src/features/session-state.js";

describe("browser session read", () => {
  it("distinguishes signed-out from a temporary outage", async () => {
    await expect(readSession(new Response(null, { status: 401 }))).resolves.toEqual({ kind: "anonymous" });
    for (const status of [403, 429, 503]) {
      await expect(readSession(new Response(null, { status }))).resolves.toEqual({ kind: "unavailable" });
    }
  });
  it("keeps malformed success closed and lets a subsequent valid read recover", async () => {
    for (const body of [null, {}, { data: { user: { id: "test" } } }]) {
      await expect(readSession(Response.json(body))).resolves.toEqual({ kind: "unavailable" });
    }
    await expect(readSession(new Response("<html>"))).resolves.toEqual({ kind: "unavailable" });
    await expect(readSession(Response.json({ data: { user: { id: "synthetic" }, csrfToken: "synthetic-token" } }))).resolves.toEqual({
      kind: "authenticated", userId: "synthetic", csrfToken: "synthetic-token",
    });
  });
});
