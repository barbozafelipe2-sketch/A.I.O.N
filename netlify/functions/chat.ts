import type { Config, Context } from "@netlify/functions";
import { safeHandler } from "../../src/server/http/handler.js";
import { chatHttp } from "../../src/server/chat/http.js";
export default (req:Request,ctx:Context)=>safeHandler("/api/v1/chat",r=>chatHttp(r,p=>ctx.waitUntil(p)))(req);
export const config: Config = {path:[
  "/api/v1/chat/messages","/api/v1/chat/reset","/api/v1/chat/diagnostics","/api/v1/chat/events","/api/v1/chat/messages/:id/content",
  "/api/v1/chat/messages/:id/segments","/api/v1/chat/messages/:id/revisions","/api/v1/chat/messages/:id/regenerate","/api/v1/tasks/:id","/api/v1/chat/messages/:id/stop",
]};
