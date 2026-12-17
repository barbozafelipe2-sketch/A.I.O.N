import type {Config} from "@netlify/functions";
import {safeHandler} from "../../src/server/http/handler.js";
import {uploadHttp} from "../../src/server/storage/upload-http.js";
export default safeHandler("/api/v1/uploads",uploadHttp);
export const config:Config={path:["/api/v1/uploads","/api/v1/uploads/:id","/api/v1/uploads/:id/parts/:partNo","/api/v1/uploads/:id/complete","/api/v1/artifacts/:id/content","/api/v1/artifacts/:id/pdf-text-preview","/api/v1/artifacts/:id/document-text-preview"]};
