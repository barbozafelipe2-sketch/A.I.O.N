/**
 * Real-MIME detection for uploaded attachments (Fase 07): the declared
 * Content-Type of an upload is a claim, never evidence. Detection reads
 * magic bytes only — it validates the file FAMILY, not safety: a file that
 * passes sniffing is type-verified, not malware-scanned, and unknown or
 * mismatched families stay quarantined.
 *
 * OOXML formats (docx/xlsx/pptx) share the ZIP container; from the head
 * bytes alone they are one family ("zip"), so a declared OOXML kind is
 * accepted at family level here and verified in depth by the artifact
 * codec when the assembled size is within the codec limit.
 */
export type SniffedKind = "pdf" | "png" | "jpeg" | "gif" | "zip" | "text" | "unknown";

export type SniffResult = Readonly<{
  kind: SniffedKind;
  /** Canonical MIME for the detected kind; null when unknown. */
  mime: string | null;
}>;

const CANONICAL_MIME: Readonly<Record<Exclude<SniffedKind, "unknown">, string>> = {
  pdf: "application/pdf",
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  zip: "application/zip",
  text: "text/plain",
};

function hasPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.byteLength < prefix.length) return false;
  return prefix.every((b, i) => bytes[i] === b);
}

const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF87 = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]; // GIF87a
const GIF89 = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]; // GIF89a
const ZIP_LOCAL = [0x50, 0x4b, 0x03, 0x04]; // PK\x03\x04
const ZIP_EMPTY = [0x50, 0x4b, 0x05, 0x06]; // PK\x05\x06 (empty archive)
const ZIP_SPANNED = [0x50, 0x4b, 0x07, 0x08]; // PK\x07\x08

/** Sniff the first bytes of a file (a few hundred bytes are enough). */
export function sniffMime(head: Uint8Array): SniffResult {
  if (hasPrefix(head, PDF)) return { kind: "pdf", mime: CANONICAL_MIME.pdf };
  if (hasPrefix(head, PNG)) return { kind: "png", mime: CANONICAL_MIME.png };
  if (hasPrefix(head, JPEG)) return { kind: "jpeg", mime: CANONICAL_MIME.jpeg };
  if (hasPrefix(head, GIF87) || hasPrefix(head, GIF89)) return { kind: "gif", mime: CANONICAL_MIME.gif };
  if (hasPrefix(head, ZIP_LOCAL) || hasPrefix(head, ZIP_EMPTY) || hasPrefix(head, ZIP_SPANNED)) {
    return { kind: "zip", mime: CANONICAL_MIME.zip };
  }
  // Text: no NUL and valid UTF-8 start. Only a weak signal — used solely to
  // accept plain-text attachments, never to override a binary family.
  if (head.byteLength > 0 && !head.includes(0)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(head);
      return { kind: "text", mime: CANONICAL_MIME.text };
    } catch {
      /* not text */
    }
  }
  return { kind: "unknown", mime: null };
}

/** Declared MIME → the sniffed family it must match. Null = not attachable. */
export function declaredFamily(declaredMime: string): SniffedKind | null {
  switch (declaredMime.toLowerCase()) {
    case "application/pdf": return "pdf";
    case "image/png": return "png";
    case "image/jpeg": return "jpeg";
    case "image/gif": return "gif";
    case "application/zip":
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
      return "zip";
    case "text/plain":
    case "text/csv":
    case "application/json":
      return "text";
    default:
      return null;
  }
}

export type AttachmentDecision =
  | Readonly<{ action: "READY"; actualMime: string }>
  | Readonly<{ action: "QUARANTINE"; reason: "ATTACHMENT_TYPE_UNSUPPORTED" | "ATTACHMENT_TYPE_MISMATCH" }>;

/**
 * Decide an attachment's fate at completion time. READY requires the
 * detected family to equal the declared family; the recorded actual MIME
 * is always the declared canonical type within that family (for OOXML the
 * declared subtype stands, since the container cannot distinguish them).
 */
export function decideAttachment(declaredMime: string, head: Uint8Array): AttachmentDecision {
  const family = declaredFamily(declaredMime);
  if (family === null) return { action: "QUARANTINE", reason: "ATTACHMENT_TYPE_UNSUPPORTED" };
  const sniffed = sniffMime(head);
  if (sniffed.kind === "unknown") return { action: "QUARANTINE", reason: "ATTACHMENT_TYPE_UNSUPPORTED" };
  if (sniffed.kind !== family) return { action: "QUARANTINE", reason: "ATTACHMENT_TYPE_MISMATCH" };
  return { action: "READY", actualMime: declaredMime.toLowerCase() };
}
