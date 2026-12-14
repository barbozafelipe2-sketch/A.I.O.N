import { describe, expect, it } from "vitest";
import { GoogleDriveDelivery, composeDriveDelivery, type DriveFetch } from "../../src/server/artifacts/drive-http";
import { deliverArtifact } from "../../src/server/artifacts/drive";
import type { AuthPool } from "../../src/server/auth/identity";
import type { Gate } from "../../src/server/artifacts/capabilities";

const folder = "pasta-drive-1";
const bytes = new TextEncoder().encode("conteudo do artefato");
const openGate: Gate = { authorizeOnce: async () => true, reconcile: async () => undefined };

/** In-memory Drive v3 surface: folder check, appProperties search,
 * multipart create and alt=media download. */
function fakeDrive() {
  const files = new Map<string, { name: string; parents: string[]; operation: string; bytes: Uint8Array }>();
  let uploads = 0, nextId = 0;
  const respond = (body: unknown, raw?: Uint8Array) => ({
    ok: true, status: 200,
    json: async () => body,
    arrayBuffer: async () => (raw ? Uint8Array.from(raw).buffer : new ArrayBuffer(0)),
  });
  const fetchImpl: DriveFetch = async (url, init) => {
    const parsed = new URL(url);
    if (init.method === "GET" && parsed.pathname === "/drive/v3/files/" + folder) {
      return respond({ mimeType: "application/vnd.google-apps.folder", trashed: false, ownedByMe: true, shared: false, capabilities: { canAddChildren: true } });
    }
    if (init.method === "GET" && parsed.pathname === "/drive/v3/files") {
      const q = parsed.searchParams.get("q") ?? "";
      const operation = /value='([^']+)'/.exec(q)?.[1];
      const found = [...files.entries()].filter(([, f]) => f.operation === operation && f.parents.includes(folder));
      return respond({ files: found.map(([id]) => ({ id })), incompleteSearch: false });
    }
    if (init.method === "POST" && parsed.pathname === "/upload/drive/v3/files") {
      uploads++;
      const body = Buffer.from(init.body!).toString("latin1");
      const meta = JSON.parse(/\{[^{}]*"appProperties"[^{}]*\{[^{}]*\}[^{}]*\}/.exec(body)![0]) as { name: string; parents: string[]; appProperties: { aion: string } };
      const id = "file-" + (++nextId);
      const mediaStart = body.indexOf("\r\n\r\n", body.indexOf(meta.name)) + 4;
      const mediaEnd = body.lastIndexOf("\r\n--");
      files.set(id, { name: meta.name, parents: meta.parents, operation: meta.appProperties.aion, bytes: new Uint8Array(Buffer.from(body.slice(mediaStart, mediaEnd), "latin1")) });
      return respond({ id });
    }
    const fileMatch = /^\/drive\/v3\/files\/(.+)$/.exec(parsed.pathname);
    if (init.method === "GET" && fileMatch) {
      const file = files.get(fileMatch[1]!);
      if (!file) return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
      if (parsed.searchParams.get("alt") === "media") return respond({}, file.bytes);
      return respond({ id: fileMatch[1], parents: file.parents, trashed: false });
    }
    throw Error("unexpected drive call: " + init.method + " " + url);
  };
  return { fetchImpl, files, uploads: () => uploads };
}

describe("google drive delivery (Fase 07)", () => {
  it("uploads once per operation and reads the bytes back", async () => {
    const drive = fakeDrive();
    const port = new GoogleDriveDelivery({ folder, tokenProvider: async () => "token" }, openGate, drive.fetchImpl);
    const signal = new AbortController().signal;
    const id = await port.putOnce("op-1", folder, "relatorio.pdf", "application/pdf", bytes, signal);
    expect(id).toBe("file-1");
    const again = await port.putOnce("op-1", folder, "relatorio.pdf", "application/pdf", bytes, signal);
    expect(again).toBe("file-1");
    expect(drive.uploads()).toBe(1);
    const back = await port.readBack(folder, id, signal);
    expect(new TextDecoder().decode(back)).toBe("conteudo do artefato");
  });

  it("refuses a folder that is shared or not owned", async () => {
    const fetchImpl: DriveFetch = async () => ({
      ok: true, status: 200,
      json: async () => ({ mimeType: "application/vnd.google-apps.folder", trashed: false, ownedByMe: true, shared: true, capabilities: { canAddChildren: true } }),
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    const port = new GoogleDriveDelivery({ folder, tokenProvider: async () => "token" }, openGate, fetchImpl);
    await expect(port.putOnce("op-1", folder, "a.pdf", "application/pdf", bytes, new AbortController().signal))
      .rejects.toThrow("DRIVE_FOLDER_DENIED");
  });

  it("deliverArtifact stays disabled without a composed port", async () => {
    const pool = { query: async () => ({ rows: [] }) } as unknown as AuthPool;
    await expect(deliverArtifact(pool, "11111111-1111-4111-8111-111111111111", {
      kind: "drive", owner: "11111111-1111-4111-8111-111111111111", operation: "22222222-2222-4222-8222-222222222222",
      folder, artifactId: "33333333-3333-4333-8333-333333333333", sha256: "a".repeat(64),
      deadline: Date.now() + 60_000, ceiling: 100,
    }, null, new AbortController().signal)).rejects.toThrow("DRIVE_DISABLED");
  });

  it("stays uncomposed without homologation, folder or token provider", () => {
    const pool = { query: async () => ({ rows: [] }) } as unknown as AuthPool;
    expect(composeDriveDelivery(pool, async () => "t", {})).toBeNull();
    expect(composeDriveDelivery(pool, null, { AION_DRIVE_DELIVERY_HOMOLOGATED: "1", AION_DRIVE_FOLDER_ID: folder })).toBeNull();
    const port = composeDriveDelivery(pool, async () => "t", { AION_DRIVE_DELIVERY_HOMOLOGATED: "1", AION_DRIVE_FOLDER_ID: folder });
    expect(port?.folder).toBe(folder);
  });
});
