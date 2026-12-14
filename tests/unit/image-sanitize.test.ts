import { describe, expect, it } from "vitest";
import { sanitizeImage } from "../../src/server/media/image-sanitize";

const limits = { maxPixels: 16_000_000, maxBytes: 4 * 1024 * 1024 };
const text = (s: string) => new TextEncoder().encode(s);
function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
function u32be(n: number) { return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]); }
function chunk(type: string, data: Uint8Array) { return concat(u32be(data.length), text(type), data, u32be(0)); }

function png(width = 2, height = 3, withText = true) {
  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(width), 0); ihdr.set(u32be(height), 4); ihdr[8] = 8; ihdr[9] = 6;
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr)];
  if (withText) parts.push(chunk("tEXt", text("Comment\0segredo")));
  parts.push(chunk("IDAT", new Uint8Array([1, 2, 3])), chunk("IEND", new Uint8Array(0)));
  return concat(...parts);
}

function jpeg(width = 4, height = 5) {
  const seg = (marker: number, data: Uint8Array) => concat(new Uint8Array([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255]), data);
  const sof = new Uint8Array(15);
  sof[0] = 8; sof[1] = (height >> 8) & 255; sof[2] = height & 255; sof[3] = (width >> 8) & 255; sof[4] = width & 255; sof[5] = 3;
  return concat(
    new Uint8Array([0xff, 0xd8]),
    seg(0xe0, text("JFIF\0")),
    seg(0xe1, text("Exif\0\0segredo")),
    seg(0xfe, text("comentario")),
    seg(0xdb, new Uint8Array(64)),
    seg(0xc0, sof),
    seg(0xda, new Uint8Array(10)),
    new Uint8Array([0x11, 0x22, 0xff, 0xd9]),
  );
}

function gif(width = 7, height = 9) {
  const header = concat(text("GIF89a"), new Uint8Array([width & 255, 0, height & 255, 0, 0, 0, 0]));
  const comment = concat(new Uint8Array([0x21, 0xfe, 5]), text("hello"), new Uint8Array([0]));
  // image descriptor (10 bytes incl. packed=0) + LZW min code + one sub-block + terminator
  const imageBlock = concat(
    new Uint8Array([0x2c, 0, 0, 0, 0, width & 255, 0, height & 255, 0, 0]),
    new Uint8Array([2, 1, 0x4c, 0]),
  );
  return concat(header, comment, imageBlock, new Uint8Array([0x3b]));
}

function webp(width = 11, height = 13) {
  const vp8xData = new Uint8Array(10);
  vp8xData[4] = (width - 1) & 255; vp8xData[5] = ((width - 1) >> 8) & 255; vp8xData[6] = ((width - 1) >> 16) & 255;
  vp8xData[7] = (height - 1) & 255; vp8xData[8] = ((height - 1) >> 8) & 255; vp8xData[9] = ((height - 1) >> 16) & 255;
  const chunkLe = (type: string, data: Uint8Array) => {
    const size = new Uint8Array([data.length & 255, (data.length >> 8) & 255, (data.length >> 16) & 255, (data.length >> 24) & 255]);
    return concat(text(type), size, data, ...(data.length % 2 ? [new Uint8Array([0])] : []));
  };
  const vp8Data = new Uint8Array([0, 0, 0, 0x9d, 0x01, 0x2a, width & 255, 0, height & 255, 0]);
  const body = concat(chunkLe("VP8X", vp8xData), chunkLe("EXIF", text("segredo")), chunkLe("VP8 ", vp8Data));
  const riffSize = 4 + body.length;
  return concat(text("RIFF"), new Uint8Array([riffSize & 255, (riffSize >> 8) & 255, (riffSize >> 16) & 255, (riffSize >> 24) & 255]), text("WEBP"), body);
}

describe("image sanitizer (Fase 07)", () => {
  it("verifies PNG dimensions and strips text chunks", () => {
    const out = sanitizeImage(png(), limits);
    expect(out.family).toBe("png");
    expect(out.width).toBe(2); expect(out.height).toBe(3);
    expect(new TextDecoder().decode(out.bytes)).not.toContain("segredo");
  });

  it("verifies JPEG dimensions and strips EXIF and comment segments, keeping JFIF", () => {
    const out = sanitizeImage(jpeg(), limits);
    expect(out.family).toBe("jpeg");
    expect(out.width).toBe(4); expect(out.height).toBe(5);
    const decoded = new TextDecoder().decode(out.bytes);
    expect(decoded).not.toContain("segredo");
    expect(decoded).not.toContain("comentario");
    expect(decoded).toContain("JFIF");
  });

  it("verifies GIF dimensions and drops comment extensions", () => {
    const out = sanitizeImage(gif(), limits);
    expect(out.family).toBe("gif");
    expect(out.width).toBe(7); expect(out.height).toBe(9);
    expect(new TextDecoder().decode(out.bytes)).not.toContain("hello");
    expect(out.bytes[out.bytes.length - 1]).toBe(0x3b);
  });

  it("verifies WebP VP8X dimensions and drops the EXIF chunk", () => {
    const out = sanitizeImage(webp(), limits);
    expect(out.family).toBe("webp");
    expect(out.width).toBe(11); expect(out.height).toBe(13);
    expect(new TextDecoder().decode(out.bytes)).not.toContain("segredo");
  });

  it("enforces pixel and byte ceilings and rejects non-images", () => {
    expect(() => sanitizeImage(png(4000, 4001), limits)).toThrow("IMAGE_LIMIT");
    expect(() => sanitizeImage(png(), { maxPixels: 100, maxBytes: 10 })).toThrow("IMAGE_LIMIT");
    expect(() => sanitizeImage(text("not an image at all"), limits)).toThrow("IMAGE_FORMAT");
    expect(() => sanitizeImage(new Uint8Array(0), limits)).toThrow("IMAGE_LIMIT");
  });
});
