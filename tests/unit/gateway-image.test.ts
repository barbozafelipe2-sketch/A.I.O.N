import { describe, expect, it } from "vitest";
import { GatewayImageSlot, composeImageSlot, type ImageTransport } from "../../src/server/media/gateway-image";
import { renderImage } from "../../src/server/media/image";
import { digest, type Gate } from "../../src/server/artifacts/capabilities";
import type { Runtime } from "../../src/server/http/runtime";

const owner = "11111111-1111-4111-8111-111111111111";
const operation = "22222222-2222-4222-8222-222222222222";

function tinyPng() {
  const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    out.set(u32(data.length), 0); out.set(new TextEncoder().encode(type), 4); out.set(data, 8);
    return out;
  };
  const ihdr = new Uint8Array(13);
  ihdr.set(u32(1), 0); ihdr.set(u32(1), 4); ihdr[8] = 8; ihdr[9] = 6;
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", new Uint8Array([1])), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const openGate: Gate = {
  authorizeOnce: async () => true,
  reconcile: async () => undefined,
};

function transportReturning(bytes: Uint8Array, seen: { url?: string; body?: unknown }) {
  const transport: ImageTransport = async (url, init) => {
    seen.url = url; seen.body = init.body;
    return { ok: true, status: 200, json: async () => ({ data: [{ b64_json: Buffer.from(bytes).toString("base64") }] }) };
  };
  return transport;
}

describe("gateway image slot (Fase 07)", () => {
  it("generates through the gateway images endpoint and returns sanitized bytes via renderImage", async () => {
    const png = tinyPng();
    const seen: { url?: string; body?: unknown } = {};
    const slot = new GatewayImageSlot(
      { baseUrl: "https://gateway.example", key: "k", modelId: "img-model" },
      openGate, async () => new Uint8Array(0), transportReturning(png, seen),
    );
    const value = await renderImage({
      kind: "image", owner, operation, slot: "img-model", prompt: "um gato",
      deadline: Date.now() + 60_000, ceiling: 1000,
    }, slot, new AbortController().signal);
    expect(seen.url).toBe("https://gateway.example/v1/images/generations");
    expect(JSON.parse(seen.body as string)).toMatchObject({ model: "img-model", prompt: "um gato" });
    expect(digest(value)).toBe(digest(png));
  });

  it("edits through the edits endpoint with the original attached when one is supplied", async () => {
    const png = tinyPng();
    const seen: { url?: string; body?: unknown } = {};
    const slot = new GatewayImageSlot(
      { baseUrl: "https://gateway.example/v1", key: "k", modelId: "img-model" },
      openGate, async () => png, transportReturning(png, seen),
    );
    const value = await renderImage({
      kind: "image", owner, operation, slot: "img-model", prompt: "mais contraste",
      original: digest(png), deadline: Date.now() + 60_000, ceiling: 1000,
    }, slot, new AbortController().signal);
    expect(seen.url).toBe("https://gateway.example/v1/images/edits");
    expect(seen.body).toBeInstanceOf(FormData);
    expect(digest(value)).toBe(digest(png));
  });

  it("stays uncomposed without homologation, gateway key or image slot", () => {
    const bare = { authPool: null, config: {} } as unknown as Runtime;
    expect(composeImageSlot(bare, {})).toBeNull();
    const configured = { authPool: {}, config: { modelImageId: "img-model" } } as unknown as Runtime;
    expect(composeImageSlot(configured, { AION_IMAGE_HOMOLOGATED: "1", NETLIFY_AI_GATEWAY_KEY: "k", OPENAI_BASE_URL: "https://other.example", AION_HOMOLOGATED_GATEWAY_URL: "https://gateway.example" })).toBeNull();
    const slot = composeImageSlot(configured, { AION_IMAGE_HOMOLOGATED: "1", NETLIFY_AI_GATEWAY_KEY: "k", OPENAI_BASE_URL: "https://gateway.example", AION_HOMOLOGATED_GATEWAY_URL: "https://gateway.example" });
    expect(slot?.approvedSlot).toBe("img-model");
  });
});
