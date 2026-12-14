import { describe, expect, it } from "vitest";
import { config } from "../../netlify/functions/auth-google-start.js";

describe("Google login admission", () => {
  it("declares an edge rate limit on login starts, not a shared app throttle", () => {
    expect(config).toMatchObject({
      path: "/api/auth/google/start",
      rateLimit: { action: "rate_limit", aggregateBy: ["ip", "domain"], windowLimit: 20, windowSize: 60 },
    });
  });
});
