import { describe, expect, it } from "vitest";
import { decideAttachment, declaredFamily, sniffMime } from "../../src/server/files/mime-sniff";

const bytes = (...head: number[]) => new Uint8Array([...head, 1, 2, 3, 4, 5, 6, 7, 8]);

describe("attachment MIME sniffing (Fase 07)", () => {
  it("detects the binary families by magic bytes", () => {
    expect(sniffMime(bytes(0x25, 0x50, 0x44, 0x46, 0x2d))).toEqual({ kind: "pdf", mime: "application/pdf" });
    expect(sniffMime(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)).kind).toBe("png");
    expect(sniffMime(bytes(0xff, 0xd8, 0xff, 0xe0)).kind).toBe("jpeg");
    expect(sniffMime(bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61)).kind).toBe("gif");
    expect(sniffMime(bytes(0x50, 0x4b, 0x03, 0x04)).kind).toBe("zip");
    expect(sniffMime(new TextEncoder().encode("plain text, no magic"))).toEqual({ kind: "text", mime: "text/plain" });
    expect(sniffMime(bytes(0x00, 0x01, 0x02)).kind).toBe("unknown");
    expect(sniffMime(new Uint8Array(0)).kind).toBe("unknown");
  });

  it("accepts an attachment only when the detected family matches the declaration", () => {
    const pdf = bytes(0x25, 0x50, 0x44, 0x46, 0x2d);
    expect(decideAttachment("application/pdf", pdf)).toEqual({ action: "READY", actualMime: "application/pdf" });
    expect(decideAttachment("image/png", pdf)).toEqual({ action: "QUARANTINE", reason: "ATTACHMENT_TYPE_MISMATCH" });
    // OOXML declarations live in the zip family.
    const zip = bytes(0x50, 0x4b, 0x03, 0x04);
    expect(decideAttachment("application/vnd.openxmlformats-officedocument.wordprocessingml.document", zip).action).toBe("READY");
    expect(decideAttachment("application/zip", zip).action).toBe("READY");
    expect(decideAttachment("application/pdf", zip)).toEqual({ action: "QUARANTINE", reason: "ATTACHMENT_TYPE_MISMATCH" });
  });

  it("quarantines undeclared families and undetectable content", () => {
    expect(declaredFamily("application/x-msdownload")).toBeNull();
    expect(decideAttachment("application/x-msdownload", bytes(0x4d, 0x5a))).toEqual({
      action: "QUARANTINE", reason: "ATTACHMENT_TYPE_UNSUPPORTED",
    });
    expect(decideAttachment("application/pdf", bytes(0x00, 0x9f, 0x01))).toEqual({
      action: "QUARANTINE", reason: "ATTACHMENT_TYPE_UNSUPPORTED",
    });
    expect(decideAttachment("text/plain", new TextEncoder().encode("nota"))).toEqual({
      action: "READY", actualMime: "text/plain",
    });
  });
});
