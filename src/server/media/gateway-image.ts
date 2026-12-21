import {platformOpenAiGatewayUrl} from "../queue/platform-executor-config.js";
import { z } from "zod";
import type { AuthPool } from "../auth/identity.js";
import type { Gate } from "../artifacts/capabilities.js";
import { createPostgresCapabilityGate } from "../artifacts/capability-gate.js";
import { fileLimit } from "../files/codec.js";
import { netlifyPrivateObjects, privateObjectKey, type PrivateObjectStore } from "../storage/private-object-store.js";
import type { Runtime } from "../http/runtime.js";
import { sanitizeImage } from "./image-sanitize.js";
import type { ImageSlot } from "./image.js";

/**
 * Image provider for the F07 image slot: the homologated AI gateway,
 * OpenAI-compatible images endpoints, behind the durable capability
 * Gate. This is the real transport the slot contract waited for —
 * generation and edit calls, strict response validation, no retries
 * (runBound reconciles an uncertain outcome instead of resubmitting).
 *
 * Composition is server-side only and returns null until the slot is
 * homologated and the gateway binding matches the homologated URL —
 * the same discipline as the brain composition. No route receives this
 * adapter from a client, and a missing homologation flag keeps
 * renderImage answering IMAGE_DISABLED exactly as before.
 */
const responseSchema = z.object({
  data: z.array(z.object({ b64_json: z.string().min(1).max(8_000_000) }).passthrough()).min(1),
}).passthrough();

export type ImageTransport = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string | FormData; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const defaultTransport: ImageTransport = async (url, init) => fetch(url, init);

export class GatewayImageSlot implements ImageSlot {
  readonly approvedSlot: string;
  private readonly generationsUrl: string;
  private readonly editsUrl: string;
  private readonly key: string;
  private readonly modelId: string;
  private readonly gate: Gate;
  private readonly originals: (owner: string, hash: string) => Promise<Uint8Array>;
  private readonly transport: ImageTransport;

  constructor(
    config: { baseUrl: string; key: string; modelId: string },
    gate: Gate,
    originals: (owner: string, hash: string) => Promise<Uint8Array>,
    transport: ImageTransport = defaultTransport,
  ) {
    const url = new URL(config.baseUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw Error("GATEWAY_URL_INVALID");
    if (!config.key || !config.modelId) throw Error("GATEWAY_CONFIG_REQUIRED");
    const root = url.pathname.replace(/\/$/, "").replace(/\/v1$/, "");
    this.generationsUrl = url.origin + root + "/v1/images/generations";
    this.editsUrl = url.origin + root + "/v1/images/edits";
    this.key = config.key;
    this.modelId = config.modelId;
    this.approvedSlot = config.modelId;
    this.gate = gate;
    this.originals = originals;
    this.transport = transport;
  }

  authorizeOnce(binding: Parameters<Gate["authorizeOnce"]>[0]) { return this.gate.authorizeOnce(binding); }
  reconcile(operation: string, receiptHash: string | null) { return this.gate.reconcile(operation, receiptHash); }

  async readOriginal(owner: string, hash: string) { return this.originals(owner, hash); }

  async decodeAndSanitize(data: Uint8Array, limits: { maxPixels: number; maxBytes: number }) {
    return sanitizeImage(data, limits).bytes;
  }

  async generate(prompt: string, original: Uint8Array | undefined, _operation: string, signal: AbortSignal) {
    let response: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      if (original) {
        const family = sanitizeImage(original, { maxPixels: 16_000_000, maxBytes: fileLimit }).family;
        const mime = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }[family];
        const form = new FormData();
        form.set("model", this.modelId);
        form.set("prompt", prompt);
        form.set("response_format", "b64_json");
        form.set("image", new Blob([Uint8Array.from(original).buffer], { type: mime }), "original." + family);
        response = await this.transport(this.editsUrl, {
          method: "POST", signal,
          headers: { authorization: "Bearer " + this.key },
          body: form,
        });
      } else {
        response = await this.transport(this.generationsUrl, {
          method: "POST", signal,
          headers: { "content-type": "application/json", authorization: "Bearer " + this.key },
          body: JSON.stringify({ model: this.modelId, prompt, n: 1, response_format: "b64_json" }),
        });
      }
    } catch { throw Error("IMAGE_PROVIDER_UNCERTAIN"); }
    if (!response.ok) throw Error("IMAGE_PROVIDER_REJECTED");
    const parsed = responseSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw Error("IMAGE_PROVIDER_INVALID");
    const bytes = Buffer.from(parsed.data.data[0]!.b64_json, "base64");
    if (!bytes.length || bytes.toString("base64") !== parsed.data.data[0]!.b64_json) throw Error("IMAGE_PROVIDER_INVALID");
    return Uint8Array.from(bytes);
  }
}

/** Resolve only a current whole image in the trusted execution scope. */
export function createArtifactOriginalReader(pool: AuthPool, store: Pick<PrivateObjectStore, "read">,
  projectId: string | null = null) {
  return async (owner: string, hash: string): Promise<Uint8Array> => {
    type Source = { id: string; artifact_id: string; storage_key: string; upload_id: string | null };
    const lookup = async () => (await pool.query<Source>(
      `SELECT v.id, a.id AS artifact_id, v.storage_key, u.id AS upload_id
       FROM artifacts a
       JOIN artifact_versions v ON v.artifact_id=a.id AND v.user_id=a.user_id AND v.id=a.current_version_id
       LEFT JOIN uploads u ON u.user_id=a.user_id AND u.artifact_id=a.id AND u.status='READY'
         AND u.total_parts=1 AND v.storage_key='manifest:' || u.id::text
       LEFT JOIN upload_parts part ON part.user_id=u.user_id AND part.upload_id=u.id AND part.part_no=1
       WHERE a.user_id=$1 AND v.sha256=$2 AND a.project_id IS NOT DISTINCT FROM $3::uuid
         AND (a.project_id IS NULL OR EXISTS(SELECT 1 FROM projects project
           WHERE project.id=a.project_id AND project.user_id=a.user_id AND project.status='ACTIVE'))
         AND a.status='READY' AND v.status='READY' AND v.mime_type IN ('image/png','image/jpeg')
         AND (a.kind LIKE 'F07:%' OR (u.id IS NOT NULL AND part.sha256=v.sha256 AND part.byte_size=v.byte_size))
       ORDER BY a.id LIMIT 1`, [owner, hash, projectId],
    )).rows[0];
    const source = await lookup();
    if (!source) return new Uint8Array(0);
    const scope = { userId: owner, objectId: source.upload_id ?? source.artifact_id, partNo: 1 };
    if (!source.upload_id && source.storage_key !== privateObjectKey(scope, hash)) return new Uint8Array(0);
    const bytes = await store.read(scope, hash);
    if (!bytes) return new Uint8Array(0);
    const current = await lookup();
    return current?.id===source.id && current.artifact_id===source.artifact_id &&
      current.upload_id===source.upload_id && current.storage_key===source.storage_key ? bytes : new Uint8Array(0);
  };
}

/** Trusted server-side composition; null until the image slot is
 * homologated and the gateway binding is the homologated one. */
export function composeImageSlot(rt: Runtime, env: Record<string, string | undefined> = process.env, projectId: string | null = null): ImageSlot | null {
  if (env.AION_IMAGE_HOMOLOGATED !== "1" || !rt.authPool || !rt.config.modelImageId) return null;
  const key = env.NETLIFY_AI_GATEWAY_KEY, baseUrl = platformOpenAiGatewayUrl(env);
  if (!key || !baseUrl) return null;
  // The blob store binds only when an original is actually read: creating
  // it eagerly would require the hosted Blobs environment at composition.
  const lazyStore: Pick<PrivateObjectStore, "read"> = {
    read: (scope, sha256) => netlifyPrivateObjects(fileLimit).read(scope, sha256),
  };
  return new GatewayImageSlot(
    { baseUrl, key, modelId: rt.config.modelImageId },
    createPostgresCapabilityGate(rt.authPool),
    createArtifactOriginalReader(rt.authPool, lazyStore, projectId),
  );
}
