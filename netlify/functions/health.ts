import type { Config } from "@netlify/functions";
import { safeHandler } from "../../src/server/http/handler.js";
import { jsonResponse, newRequestId } from "../../src/server/http/handler.js";
import { successBody } from "../../src/shared/contracts/api.js";

/** GET /api/v1/health — public, generic process state only (cap. 20.6.5). */
export default safeHandler("/api/v1/health", async (): Promise<Response> => {
  return jsonResponse(
    200,
    successBody({ status: "ok", version: "0.1.0", phase: "01-foundation" }, newRequestId()),
  );
});

export const config: Config = { path: "/api/v1/health" };
