import { constants } from "node:fs";
import { open } from "node:fs/promises";

/** Read evidence from a single regular descriptor, with bounded memory. */
export async function readBoundedEvidenceBytes(path, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 4 * 1024 * 1024)
    throw Error("INVALID_EVIDENCE_LIMIT");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maxBytes)) throw Error("INVALID_EVIDENCE_FILE");
    const bytes = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (offset > maxBytes || BigInt(offset) !== before.size || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw Error("EVIDENCE_FILE_CHANGED");
    }
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

export async function readBoundedEvidenceJson(path, maxBytes) {
  const bytes = await readBoundedEvidenceBytes(path, maxBytes);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
