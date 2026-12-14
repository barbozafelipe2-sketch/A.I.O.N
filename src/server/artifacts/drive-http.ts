import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuthPool } from "../auth/identity.js";
import type { Gate } from "./capabilities.js";
import { createPostgresCapabilityGate } from "./capability-gate.js";
import type { DrivePort } from "./drive.js";

/**
 * Google Drive transport for artifact delivery (Fase 07): a real
 * DrivePort over the Drive v3 API, following the Fase 05 workspace
 * export discipline — the target folder is re-verified on every call
 * (a real folder, owned by the user, unshared, writable), creation is
 * idempotent per operation through an appProperties key, and bytes are
 * read back so deliverArtifact can verify integrity before settling.
 *
 * The OAuth token stays with the integrations layer (Fase 05): this
 * module only receives a token provider — the typed integration point —
 * and never stores, logs or returns a token. Composition returns null
 * until delivery is homologated with a configured folder, so the drive
 * job kind keeps answering DRIVE_DISABLED exactly as before.
 */
export type DriveTokenProvider = () => Promise<string>;
export type DriveFetch = (url: string, init: {
  method: string; headers: Record<string, string>; body?: Uint8Array; signal: AbortSignal;
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;

const DRIVE = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart";
const fileId = z.string().regex(/^[\w-]{1,200}$/);
const folderSchema = z.object({
  mimeType: z.literal("application/vnd.google-apps.folder"),
  trashed: z.literal(false),
  ownedByMe: z.literal(true),
  shared: z.literal(false),
  capabilities: z.object({ canAddChildren: z.literal(true) }).passthrough(),
}).passthrough();
const searchSchema = z.object({
  files: z.array(z.object({ id: fileId }).passthrough()).max(1),
  incompleteSearch: z.literal(false).optional(),
}).passthrough();
const metaSchema = z.object({
  id: fileId,
  parents: z.array(z.string()).optional(),
  trashed: z.boolean().optional(),
}).passthrough();

const defaultFetch: DriveFetch = async (url, init) => fetch(url, init);

export class GoogleDriveDelivery implements DrivePort {
  readonly folder: string;
  private readonly tokenProvider: DriveTokenProvider;
  private readonly gate: Gate;
  private readonly request: DriveFetch;

  constructor(config: { folder: string; tokenProvider: DriveTokenProvider }, gate: Gate, request: DriveFetch = defaultFetch) {
    if (!/^[\w-]{1,200}$/.test(config.folder)) throw Error("DRIVE_FOLDER_INVALID");
    this.folder = config.folder;
    this.tokenProvider = config.tokenProvider;
    this.gate = gate;
    this.request = request;
  }

  authorizeOnce(binding: Parameters<Gate["authorizeOnce"]>[0]) { return this.gate.authorizeOnce(binding); }
  reconcile(operation: string, receiptHash: string | null) { return this.gate.reconcile(operation, receiptHash); }

  private async call(url: string, init: { method: string; body?: Uint8Array; type?: string }, signal: AbortSignal) {
    const token = await this.tokenProvider();
    if (!token) throw Error("DRIVE_UNAUTHORIZED");
    let response: Awaited<ReturnType<DriveFetch>>;
    try {
      response = await this.request(url, {
        method: init.method, signal,
        headers: { authorization: "Bearer " + token, ...(init.type ? { "content-type": init.type } : {}) },
        ...(init.body ? { body: init.body } : {}),
      });
    } catch { throw Error("DRIVE_TRANSPORT_UNCERTAIN"); }
    if (!response.ok) throw Error("DRIVE_TRANSPORT_REJECTED");
    return response;
  }

  private async verifyFolder(signal: AbortSignal) {
    const response = await this.call(
      DRIVE + "/" + this.folder + "?fields=mimeType,trashed,ownedByMe,shared,capabilities(canAddChildren)",
      { method: "GET" }, signal,
    );
    if (!folderSchema.safeParse(await response.json().catch(() => null)).success) throw Error("DRIVE_FOLDER_DENIED");
  }

  async putOnce(operation: string, folder: string, name: string, mime: string, bytes: Uint8Array, signal: AbortSignal) {
    if (folder !== this.folder) throw Error("DRIVE_FOLDER_DENIED");
    await this.verifyFolder(signal);
    const query = new URLSearchParams({
      q: "trashed=false and '" + folder + "' in parents and appProperties has { key='aion' and value='" + operation + "' }",
      fields: "files(id),incompleteSearch", pageSize: "2",
    });
    const found = searchSchema.safeParse(await (await this.call(DRIVE + "?" + query, { method: "GET" }, signal)).json().catch(() => null));
    if (!found.success) throw Error("DRIVE_TRANSPORT_INVALID");
    const existing = found.data.files[0]?.id;
    if (existing) return existing;
    const boundary = randomUUID();
    const head = Buffer.from(
      "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
      JSON.stringify({ name, parents: [folder], appProperties: { aion: operation } }) +
      "\r\n--" + boundary + "\r\nContent-Type: " + mime + "\r\n\r\n", "utf8");
    const tail = Buffer.from("\r\n--" + boundary + "--\r\n", "utf8");
    const body = Buffer.concat([head, Buffer.from(bytes), tail]);
    const created = await this.call(UPLOAD, { method: "POST", body, type: "multipart/related; boundary=" + boundary }, signal);
    const id = fileId.safeParse((await created.json().catch(() => null) as { id?: unknown } | null)?.id);
    if (!id.success) throw Error("DRIVE_TRANSPORT_INVALID");
    return id.data;
  }

  async readBack(folder: string, id: string, signal: AbortSignal) {
    if (folder !== this.folder || !fileId.safeParse(id).success) throw Error("DRIVE_REF");
    const meta = metaSchema.safeParse(await (await this.call(
      DRIVE + "/" + id + "?fields=id,parents,trashed", { method: "GET" }, signal)).json().catch(() => null));
    if (!meta.success || meta.data.trashed === true || !(meta.data.parents ?? []).includes(folder)) throw Error("DRIVE_REF");
    const response = await this.call(DRIVE + "/" + id + "?alt=media", { method: "GET" }, signal);
    return new Uint8Array(await response.arrayBuffer());
  }
}

/** Trusted server-side composition; null until Drive delivery is
 * homologated, a folder is configured and the integrations layer
 * supplies the token provider (Fase 05 owns OAuth). */
export function composeDriveDelivery(
  pool: AuthPool,
  tokenProvider: DriveTokenProvider | null,
  env: Record<string, string | undefined> = process.env,
): DrivePort | null {
  if (env.AION_DRIVE_DELIVERY_HOMOLOGATED !== "1" || !tokenProvider) return null;
  const folder = env.AION_DRIVE_FOLDER_ID;
  if (!folder) return null;
  return new GoogleDriveDelivery({ folder, tokenProvider }, createPostgresCapabilityGate(pool));
}
