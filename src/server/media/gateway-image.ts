import {createHash} from "node:crypto";
import {platformOpenAiGatewayUrl} from "../queue/platform-executor-config.js";
import {productionFeature} from "../config/production-feature.js";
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
 * Composition is server-side only. A configured production route can
 * dispatch without a separate readiness attestation; explicit opt-outs
 * remain effective and the durable gate always authorizes first.
 */
const responseSchema = z.object({
  data: z.array(z.object({ b64_json: z.string().min(1).max(8_000_000) }).passthrough()).min(1),
}).passthrough();
const usageSchema=z.object({
  input_tokens:z.number().int().safe().nonnegative(),
  input_tokens_details:z.object({text_tokens:z.number().int().safe().nonnegative(),image_tokens:z.number().int().safe().nonnegative()}),
  output_tokens:z.number().int().safe().nonnegative(),
});
/** Netlify/OpenAI published standard rates in micro-USD/token for Sunburst
 * 2.6. This computes an estimate from returned usage, not a bill or cap. */
export function estimateSunburstMicrousd(model:string,raw:unknown){
  if(model!=="gpt-image-2.6-sunburst")return undefined;
  const usage=usageSchema.safeParse(raw);if(!usage.success)return undefined;
  const {input_tokens,input_tokens_details:{text_tokens,image_tokens},output_tokens}=usage.data;
  if(text_tokens+image_tokens!==input_tokens)return undefined;
  const total=text_tokens*5+image_tokens*8+output_tokens*30;
  return Number.isSafeInteger(total)&&total>0?total:undefined;
}

export type ImageTransport = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string | FormData; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const defaultTransport: ImageTransport = async (url, init) => {
  const res=await fetch(url,{...init,redirect:"error",credentials:"omit"});
  return {ok:res.ok,status:res.status,async json(){
    const reader=res.body?.getReader();if(!reader)throw Error("IMAGE_PROVIDER_INVALID");
    const chunks:Uint8Array[]=[];let size=0;
    try{
      for(;;){const {done,value}=await reader.read();if(done)break;
        size+=value.byteLength;if(size>9_000_000)throw Error("IMAGE_PROVIDER_INVALID");chunks.push(value);}
      return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))) as unknown;
    }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  }};
};

export class GatewayImageSlot implements ImageSlot {
  readonly approvedSlot: string;
  private readonly generationsUrl: string;
  private readonly editsUrl: string;
  private readonly key: string;
  private readonly modelId: string;
  private readonly gate: Gate;
  private readonly originals: (owner: string, hash: string) => Promise<Uint8Array>;
  private readonly transport: ImageTransport;
  private usageEstimate:{operation:string;microusd:number}|undefined;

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
    this.usageEstimate=undefined;
    let response: { ok: boolean; status: number; json(): Promise<unknown> };
    const gptImage=this.modelId.startsWith("gpt-image-");
    try {
      if (original) {
        const family = sanitizeImage(original, { maxPixels: 16_000_000, maxBytes: fileLimit }).family;
        const mime = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }[family];
        const form = new FormData();
        form.set("model", this.modelId);
        form.set("prompt", prompt);
        // GPT Image (including Sunburst 2.6) always returns base64.
        // The legacy response_format parameter is not supported.
        if(gptImage)form.set("output_format","png");
        else form.set("response_format","b64_json");
        form.set("n","1");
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
          body: JSON.stringify({ model: this.modelId, prompt, n: 1, ...(gptImage?{output_format:"png"}:{response_format:"b64_json"}) }),
        });
      }
    } catch { throw Error("IMAGE_PROVIDER_UNCERTAIN"); }
    if (!response.ok) throw Error("IMAGE_PROVIDER_REJECTED");
    const parsed = responseSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw Error("IMAGE_PROVIDER_INVALID");
    const bytes = Buffer.from(parsed.data.data[0]!.b64_json, "base64");
    if (!bytes.length || bytes.toString("base64") !== parsed.data.data[0]!.b64_json) throw Error("IMAGE_PROVIDER_INVALID");
    const estimated=estimateSunburstMicrousd(this.modelId,parsed.data.usage);
    if(estimated!==undefined)this.usageEstimate={operation:_operation,microusd:estimated};
    return Uint8Array.from(bytes);
  }
  estimatedCostMicrousd(operation:string){
    return this.usageEstimate?.operation===operation?this.usageEstimate.microusd:undefined;
  }
}

type OriginalImageSource = {
  id: string;
  artifact_id: string;
  storage_key: string;
  upload_id: string | null;
  total_parts: number | null;
  bytes: string;
};

/** Assemble the exact immutable upload manifest, never a partial original. */
async function readMultipartImage(
  pool: AuthPool, store: Pick<PrivateObjectStore,"read">, owner: string,
  uploadId: string, count: number, expectedSize: number, hash: string,
): Promise<Uint8Array | null> {
  if(!Number.isSafeInteger(count)||count<2||count>256||
    !Number.isSafeInteger(expectedSize)||expectedSize<1||expectedSize>fileLimit)return null;
  const {rows}=await pool.query<{part_no:number;sha256:string;byte_size:string;storage_key:string}>(
    "SELECT part_no,sha256,byte_size::text,storage_key FROM upload_parts WHERE user_id=$1 AND upload_id=$2 ORDER BY part_no LIMIT 257",
    [owner,uploadId]);
  if(rows.length!==count)return null;

  const chunks:Uint8Array[]=[];
  let total=0;
  for(let i=0;i<rows.length;i++){
    const part=rows[i]!,size=Number(part.byte_size),scope={userId:owner,objectId:uploadId,partNo:i+1};
    if(part.part_no!==i+1||!Number.isSafeInteger(size)||size<1||(total+=size)>expectedSize||
      !/^[a-f0-9]{64}$/.test(part.sha256)||part.storage_key!==privateObjectKey(scope,part.sha256))return null;
    const bytes=await store.read(scope,part.sha256);
    if(!bytes||bytes.byteLength!==size)return null;
    chunks.push(bytes);
  }
  const image=Buffer.concat(chunks,total);
  return total===expectedSize&&createHash("sha256").update(image).digest("hex")===hash?image:null;
}

/** Resolve only a current whole image in the trusted execution scope. */
export function createArtifactOriginalReader(pool: AuthPool, store: Pick<PrivateObjectStore, "read">,
  projectId: string | null = null) {
  return async (owner: string, hash: string): Promise<Uint8Array> => {
    const lookup = async () => (await pool.query<OriginalImageSource>(
      `SELECT v.id, a.id AS artifact_id, v.storage_key, u.id AS upload_id,u.total_parts,v.byte_size::text AS bytes
       FROM artifacts a
       JOIN artifact_versions v ON v.artifact_id=a.id AND v.user_id=a.user_id AND v.id=a.current_version_id
       LEFT JOIN uploads u ON u.user_id=a.user_id AND u.artifact_id=a.id AND u.status='READY'
         AND u.total_parts BETWEEN 1 AND 256 AND v.storage_key='manifest:' || u.id::text
       LEFT JOIN upload_parts part ON part.user_id=u.user_id AND part.upload_id=u.id AND part.part_no=1
       WHERE a.user_id=$1 AND v.sha256=$2 AND a.project_id IS NOT DISTINCT FROM $3::uuid
         AND (a.project_id IS NULL OR EXISTS(SELECT 1 FROM projects project
           WHERE project.id=a.project_id AND project.user_id=a.user_id AND project.status='ACTIVE'))
         AND a.status='READY' AND v.status='READY' AND v.mime_type IN ('image/png','image/jpeg') AND v.byte_size BETWEEN 1 AND $4
         AND (a.kind LIKE 'F07:%' OR (u.id IS NOT NULL AND part.part_no=1 AND (u.total_parts>1 OR (part.sha256=v.sha256 AND part.byte_size=v.byte_size))))
       ORDER BY a.id LIMIT 1`, [owner, hash, projectId,fileLimit],
    )).rows[0];
    const source = await lookup();
    if (!source) return new Uint8Array(0);
    const scope = { userId: owner, objectId: source.upload_id ?? source.artifact_id, partNo: 1 };
    if (!source.upload_id && source.storage_key !== privateObjectKey(scope, hash)) return new Uint8Array(0);
    const bytes = source.upload_id&&(source.total_parts??0)>1
      ?await readMultipartImage(pool,store,owner,source.upload_id,source.total_parts!,Number(source.bytes),hash)
      :await store.read(scope, hash);
    if (!bytes) return new Uint8Array(0);
    const current = await lookup();
    return current?.id===source.id && current.artifact_id===source.artifact_id &&
      current.upload_id===source.upload_id && current.storage_key===source.storage_key &&
      current.total_parts===source.total_parts && current.bytes===source.bytes ? bytes : new Uint8Array(0);
  };
}

/** A single predicate shared by UI status, quote and dispatch. */
export function imageGatewayConfig(modelId:string|undefined,env:Record<string,string|undefined>=process.env){
  if(!productionFeature(env,"AION_IMAGE_HOMOLOGATED")||!modelId||!/^[A-Za-z0-9._/-]{1,120}$/.test(modelId))return null;
  const key=env.NETLIFY_AI_GATEWAY_KEY,baseUrl=platformOpenAiGatewayUrl(env);
  return key&&baseUrl?{baseUrl,key,modelId}:null;
}
/** Trusted server-side composition; no provider is inferred or substituted. */
export function composeImageSlot(rt: Runtime, env: Record<string, string | undefined> = process.env, projectId: string | null = null): ImageSlot | null {
  const config=imageGatewayConfig(rt.config.modelImageId,env);
  if(!rt.authPool||!config)return null;
  // The blob store binds only when an original is actually read: creating
  // it eagerly would require the hosted Blobs environment at composition.
  const lazyStore: Pick<PrivateObjectStore, "read"> = {
    read: (scope, sha256) => netlifyPrivateObjects(fileLimit).read(scope, sha256),
  };
  return new GatewayImageSlot(
    config,
    createPostgresCapabilityGate(rt.authPool),
    createArtifactOriginalReader(rt.authPool, lazyStore, projectId),
  );
}
