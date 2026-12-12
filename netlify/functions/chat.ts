import type { Config } from "@netlify/functions";
import { safeHandler } from "../../src/server/http/handler.js";
import { chatHttp } from "../../src/server/chat/http.js";
export default safeHandler("/api/v1/chat",chatHttp);
export const config: Config = {path:[
  "/api/v1/chat/messages","/api/v1/chat/events","/api/v1/chat/messages/:id/content",
  "/api/v1/chat/messages/:id/segments","/api/v1/tasks/:id",
]};
