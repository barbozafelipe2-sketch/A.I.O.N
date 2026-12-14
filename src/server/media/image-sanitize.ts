/**
 * Bounded image verification and metadata stripping (Fase 07, image slot).
 *
 * This is a header-level sanitizer, not a decoder: it proves the bytes are
 * a well-formed PNG, JPEG, GIF or WebP container, extracts the declared
 * dimensions and enforces the pixel/byte ceilings, and rebuilds the
 * container without metadata carriers (EXIF/XMP/text chunks, JPEG APPn
 * and COM segments, GIF comment extensions). Pixel data is never
 * interpreted or re-encoded, so a hostile payload inside the image data
 * itself remains the rendering platform's problem — the same boundary
 * the file codec documents for its formats.
 */
export type ImageFamily = "png" | "jpeg" | "gif" | "webp";
export type SanitizedImage = Readonly<{ bytes: Uint8Array; family: ImageFamily; width: number; height: number }>;

const u32be = (b: Uint8Array, o: number) => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
const u16be = (b: Uint8Array, o: number) => (b[o]! << 8) | b[o + 1]!;
const u16le = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u24le = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16);

function checkLimits(width: number, height: number, bytes: number, limits: { maxPixels: number; maxBytes: number }) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) throw Error("IMAGE_FORMAT");
  if (width * height > limits.maxPixels || bytes > limits.maxBytes) throw Error("IMAGE_LIMIT");
}

function sanitizePng(b: Uint8Array, limits: { maxPixels: number; maxBytes: number }): SanitizedImage {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 33 || !signature.every((v, i) => b[i] === v)) throw Error("IMAGE_FORMAT");
  const typeAt = (o: number) => String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!);
  if (typeAt(12) !== "IHDR" || u32be(b, 8) !== 13) throw Error("IMAGE_FORMAT");
  const width = u32be(b, 16), height = u32be(b, 20);
  checkLimits(width, height, b.length, limits);
  const keep = new Set(["IHDR", "PLTE", "IDAT", "tRNS", "IEND"]);
  const parts: Uint8Array[] = [b.slice(0, 8)];
  let offset = 8, sawIend = false;
  while (offset + 12 <= b.length) {
    const length = u32be(b, offset);
    const end = offset + 12 + length;
    if (end > b.length) throw Error("IMAGE_FORMAT");
    const type = typeAt(offset + 4);
    if (keep.has(type)) parts.push(b.slice(offset, end));
    offset = end;
    if (type === "IEND") { sawIend = true; break; }
  }
  if (!sawIend) throw Error("IMAGE_FORMAT");
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return { bytes: out, family: "png", width, height };
}

function sanitizeJpeg(b: Uint8Array, limits: { maxPixels: number; maxBytes: number }): SanitizedImage {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) throw Error("IMAGE_FORMAT");
  const parts: Uint8Array[] = [b.slice(0, 2)];
  let offset = 2, width = 0, height = 0;
  while (offset + 2 <= b.length) {
    if (b[offset] !== 0xff) throw Error("IMAGE_FORMAT");
    const marker = b[offset + 1]!;
    if (marker === 0xda) { // SOS: entropy data runs to the end of the stream.
      parts.push(b.slice(offset));
      offset = b.length;
      break;
    }
    if (marker === 0xd9) { parts.push(b.slice(offset, offset + 2)); offset += 2; break; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { parts.push(b.slice(offset, offset + 2)); offset += 2; continue; }
    if (offset + 4 > b.length) throw Error("IMAGE_FORMAT");
    const length = u16be(b, offset + 2);
    const end = offset + 2 + length;
    if (length < 2 || end > b.length) throw Error("IMAGE_FORMAT");
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) { height = u16be(b, offset + 5); width = u16be(b, offset + 7); }
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const keep = !isApp || marker === 0xe0; // keep APP0 (JFIF), drop APP1-APP15 (EXIF/XMP) and COM.
    if (keep && marker !== 0xfe) parts.push(b.slice(offset, end));
    offset = end;
  }
  if (!width || !height) throw Error("IMAGE_FORMAT");
  checkLimits(width, height, b.length, limits);
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return { bytes: out, family: "jpeg", width, height };
}

function sanitizeGif(b: Uint8Array, limits: { maxPixels: number; maxBytes: number }): SanitizedImage {
  const header = String.fromCharCode(...b.slice(0, 6));
  if (b.length < 13 || (header !== "GIF87a" && header !== "GIF89a")) throw Error("IMAGE_FORMAT");
  const width = u16le(b, 6), height = u16le(b, 8);
  checkLimits(width, height, b.length, limits);
  const parts: Uint8Array[] = [];
  let offset = 13;
  if (b[10]! & 0x80) offset += 3 * 2 ** ((b[10]! & 0x07) + 1); // global color table
  parts.push(b.slice(0, offset));
  const subBlocks = (from: number) => {
    let at = from;
    for (;;) {
      if (at >= b.length) throw Error("IMAGE_FORMAT");
      const size = b[at]!;
      at += 1 + size;
      if (size === 0) return at;
      if (at > b.length) throw Error("IMAGE_FORMAT");
    }
  };
  while (offset < b.length) {
    const introducer = b[offset]!;
    if (introducer === 0x3b) { parts.push(b.slice(offset, offset + 1)); offset += 1; break; }
    if (introducer === 0x21) {
      const label = b[offset + 1]!;
      const end = subBlocks(offset + 2);
      if (label !== 0xfe) parts.push(b.slice(offset, end)); // drop comment extensions
      offset = end;
      continue;
    }
    if (introducer === 0x2c) {
      let at = offset + 10;
      if (b[offset + 9]! & 0x80) at += 3 * 2 ** ((b[offset + 9]! & 0x07) + 1);
      at += 1; // LZW minimum code size
      const end = subBlocks(at);
      parts.push(b.slice(offset, end));
      offset = end;
      continue;
    }
    throw Error("IMAGE_FORMAT");
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return { bytes: out, family: "gif", width, height };
}

function sanitizeWebp(b: Uint8Array, limits: { maxPixels: number; maxBytes: number }): SanitizedImage {
  if (b.length < 20 || String.fromCharCode(...b.slice(0, 4)) !== "RIFF" || String.fromCharCode(...b.slice(8, 12)) !== "WEBP") {
    throw Error("IMAGE_FORMAT");
  }
  let width = 0, height = 0, animated = false;
  const chunks: { type: string; start: number; end: number }[] = [];
  let offset = 12;
  while (offset + 8 <= b.length) {
    const type = String.fromCharCode(b[offset]!, b[offset + 1]!, b[offset + 2]!, b[offset + 3]!);
    const size = (b[offset + 4]! | (b[offset + 5]! << 8) | (b[offset + 6]! << 16) | (b[offset + 7]! << 24)) >>> 0;
    const end = offset + 8 + size + (size % 2);
    if (end > b.length) throw Error("IMAGE_FORMAT");
    chunks.push({ type, start: offset, end });
    const data = offset + 8;
    if (type === "VP8X" && size >= 10) {
      animated = (b[data]! & 0x02) !== 0;
      width = u24le(b, data + 4) + 1;
      height = u24le(b, data + 7) + 1;
    } else if (type === "VP8 " && size >= 10) {
      if (b[data + 3] !== 0x9d || b[data + 4] !== 0x01 || b[data + 5] !== 0x2a) throw Error("IMAGE_FORMAT");
      width = u16le(b, data + 6) & 0x3fff;
      height = u16le(b, data + 8) & 0x3fff;
    } else if (type === "VP8L" && size >= 5) {
      if (b[data] !== 0x2f) throw Error("IMAGE_FORMAT");
      const packed = (b[data + 1]! | (b[data + 2]! << 8) | (b[data + 3]! << 16) | (b[data + 4]! << 24)) >>> 0;
      width = (packed & 0x3fff) + 1;
      height = ((packed >> 14) & 0x3fff) + 1;
    }
    offset = end;
  }
  if (!width || !height) throw Error("IMAGE_FORMAT");
  checkLimits(width, height, b.length, limits);
  if (animated) return { bytes: b, family: "webp", width, height }; // frame-level metadata stays; dimensions verified
  const kept = chunks.filter(c => c.type !== "EXIF" && c.type !== "XMP ");
  const body = kept.reduce((n, c) => n + (c.end - c.start), 0);
  const out = new Uint8Array(12 + body);
  out.set(b.slice(0, 12), 0);
  const riffSize = 4 + body;
  out[4] = riffSize & 0xff; out[5] = (riffSize >> 8) & 0xff; out[6] = (riffSize >> 16) & 0xff; out[7] = (riffSize >> 24) & 0xff;
  let at = 12;
  for (const c of kept) { out.set(b.slice(c.start, c.end), at); at += c.end - c.start; }
  return { bytes: out, family: "webp", width, height };
}

/** Verify container family and dimensions, enforce the ceilings and strip
 * metadata. Throws IMAGE_FORMAT / IMAGE_LIMIT, mirroring the slot codes. */
export function sanitizeImage(data: Uint8Array, limits: { maxPixels: number; maxBytes: number }): SanitizedImage {
  if (!data.length || data.length > limits.maxBytes) throw Error("IMAGE_LIMIT");
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50) return sanitizePng(data, limits);
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) return sanitizeJpeg(data, limits);
  if (data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return sanitizeGif(data, limits);
  if (data.length >= 12 && data[0] === 0x52 && data[1] === 0x49) return sanitizeWebp(data, limits);
  throw Error("IMAGE_FORMAT");
}
