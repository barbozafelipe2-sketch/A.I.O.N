import { matchesSkillSourceHash, type SkillRecord } from "./registry";
import { pickSkillMetadata } from "./review-evidence";

type Pin = NonNullable<SkillRecord["source"]>;
type Reader = (pin: Pin) => Promise<Uint8Array>;
type Proof = Readonly<{ id: string; revision: string; sha256: string; bytes: number }>;
const maxBytes = 128 * 1024;

// Explicit, server-only adapter for public sources. No token forwarding, mutable
// refs, redirect following or fallback to another revision.
async function readPublicSource(pin: Pin) {
  return readBounded(`https://raw.githubusercontent.com/${pin.repository}/${pin.revision}/${pin.path}`, {});
}

// The token must come from a trusted server secret scoped to Contents: read.
// The caller can supply only IDs, never a URL, repository or ref.
export function createPrivateSourceReview(token: string) {
  if (!token.trim() || /\s/.test(token)) throw Error("SKILL_READER_CREDENTIAL_REQUIRED");
  return createSourceReview(pin => readBounded(
    `https://api.github.com/repos/${pin.repository}/contents/${pin.path}?ref=${pin.revision}`,
    { Accept: "application/vnd.github.raw+json", Authorization: "Bearer " + token },
  ));
}

async function readBounded(url: string, headers: Record<string, string>) {
  const response = await fetch(url, {
    method: "GET", redirect: "error", credentials: "omit", headers, signal: AbortSignal.timeout(5000),
  });
  if (response.status !== 200 || !response.body) throw Error("SKILL_SOURCE_UNAVAILABLE");
  const reader = response.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maxBytes - size) throw Error("SKILL_SOURCE_TOO_LARGE");
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel();
  }
  return bytes.subarray(0, size);
}

// The cache contains verified metadata only, bounded by the immutable catalog.
// Skill instructions never enter a prompt, tool registry or executable context.
export function createSourceReview(read: Reader = readPublicSource) {
  const cache = new Map<string, Promise<Proof>>();
  return async (request: unknown) => {
    const { records, missingIds } = pickSkillMetadata(request);
    if (missingIds.length || records.some(r => !r.source)) throw Error("SKILL_SOURCE_UNKNOWN");
    const proofs: Proof[] = [];
    let reads = 0, bytesRead = 0;
    for (const record of records) {
      const pin = record.source!;
      const key = [record.id, pin.revision, pin.sha256].join(":");
      let pending = cache.get(key);
      const hit = !!pending;
      if (!pending) {
        reads++;
        pending = Promise.resolve().then(async () => {
          const bytes = await read(pin);
          if (!matchesSkillSourceHash(record, bytes)) throw Error("SKILL_INTEGRITY_FAILED");
          return Object.freeze({ id: record.id, revision: pin.revision, sha256: pin.sha256, bytes: bytes.byteLength });
        });
        cache.set(key, pending);
      }
      try {
        const proof = await pending;
        if (!hit) bytesRead += proof.bytes;
        proofs.push(proof);
      } catch (error) {
        if (cache.get(key) === pending) cache.delete(key);
        throw error;
      }
    }
    return Object.freeze({ proofs: Object.freeze(proofs), reads, bytesRead, executionEnabled: false });
  };
}
