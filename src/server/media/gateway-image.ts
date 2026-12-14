import { z } from "zod";
import type { AuthPool } from "../auth/identity.js";
import type { Gate } from "../artifacts/capabilities.js";
import { createPostgresCapabilityGate } from "../artifacts/capability-gate.js";
import { fileLimit } from "../files/codec.js";
import { netlifyPrivateObjects, type PrivateObjectStore } from "../storage/private-object-store.js";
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

/** Read a stored original by content hash: a produced artifact's current
 * version (single private object) or a single upload part whose own hash
 * is the content hash. Anything else is simply not an original this slot
 * can open — renderImage verifies the digest and rejects the mismatch. */
export function createArtifactOriginalReader(pool: AuthPool, store: Pick<PrivateObjectStore, "read">) {
  return async (owner: string, hash: string): Promise<Uint8Array> => {
    const { rows: [produced] } = await pool.query<{ artifact_id: string }>(
      `SELECT v.artifact_id FROM artifact_versions v
       JOIN artifacts a ON a.id = v.artifact_id AND a.user_id = v.user_id AND a.current_version_id = v.id
       WHERE v.user_id = $1 AND v.sha256 = $2 AND a.status = 'READY' AND v.status = 'READY' LIMIT 1`,
      [owner, hash],
    );
    if (produced) {
      return (await store.read({ userId: owner, objectId: produced.artifact_id, partNo: 1 }, hash)) ?? new Uint8Array(0);
    }
    const { rows: [part] } = await pool.query<{ upload_id: string; part_no: number }>(
      `SELECT p.upload_id, p.part_no FROM upload_parts p
       JOIN uploads u ON u.id = p.upload_id AND u.user_id = p.user_id
       WHERE p.user_id = $1 AND p.sha256 = $2 AND u.status = 'READY' LIMIT 1`,
      [owner, hash],
    );
    if (part) {
      return (await store.read({ userId: owner, objectId: part.upload_id, partNo: part.part_no }, hash)) ?? new Uint8Array(0);
    }
    return new Uint8Array(0);
  };
}

/** Trusted server-side composition; null until the image slot is
 * homologated and the gateway binding is the homologated one. */
export function composeImageSlot(rt: Runtime, env: Record<string, string | undefined> = process.env): ImageSlot | null {
  if (env.AION_IMAGE_HOMOLOGATED !== "1" || !rt.authPool || !rt.config.modelImageId) return null;
  const key = env.NETLIFY_AI_GATEWAY_KEY, baseUrl = env.OPENAI_BASE_URL;
  if (!key || !baseUrl || baseUrl !== env.AION_HOMOLOGATED_GATEWAY_URL) return null;
  // The blob store binds only when an original is actually read: creating
  // it eagerly would require the hosted Blobs environment at composition.
  const lazyStore: Pick<PrivateObjectStore, "read"> = {
    read: (scope, sha256) => netlifyPrivateObjects(fileLimit).read(scope, sha256),
  };
  return new GatewayImageSlot(
    { baseUrl, key, modelId: rt.config.modelImageId },
    createPostgresCapabilityGate(rt.authPool),
    createArtifactOriginalReader(rt.authPool, lazyStore),
  );
}
