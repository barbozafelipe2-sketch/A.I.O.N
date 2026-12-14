import { createHash } from "node:crypto";
import { z } from "zod";
import { authorizeToolCall, type ToolRegistration } from "../security/authorize";

// Trusted scope comes from the caller's authenticated project lookup.
// Return references only, never document bodies or cross-project identifiers.
const scopeSchema = z.object({
  userId: z.string().uuid(), projectId: z.string().uuid(),
  version: z.number().int().positive().safe(),
}).strict();
const reference = scopeSchema.extend({ id: z.string().uuid() });
export function anchor(scope: unknown, input: unknown) {
  const current = scopeSchema.parse(scope);
  const refs = z.array(reference).min(1).max(32).parse(input);
  if (refs.some(r => r.userId !== current.userId || r.projectId !== current.projectId))
    throw Error("ANCHOR_SCOPE");
  if (refs.some(r => r.version !== current.version)) throw Error("ANCHOR_STALE");
  return Object.freeze({ version: current.version, refs: Object.freeze([...new Set(refs.map(r => r.id))]) });
}

// Inventory audit only. A successful gate does not schedule or invoke anything.
export function auditAutomation(tool: ToolRegistration | null) {
  const gate = authorizeToolCall(tool, { hasRecordedApproval: false, hasRecentReauth: false });
  return Object.freeze({
    risk: tool?.risk ?? "UNKNOWN",
    disposition: !gate?.allowed ? gate?.reason ?? "UNSUPPORTED" :
      tool?.risk === "READ_ONLY" ? "READ_ONLY" : "REVIEW_CHANGE",
    actions: Object.freeze([]),
  });
}

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
// Untrusted bytes can identify a source but cannot describe a tool call,
// change policy, grant access or enter an instruction channel.
export function quarantine(input: unknown) {
  const data = z.object({ content: z.string().min(1).max(131072) }).strict().parse(input);
  const bytes = Buffer.from(data.content);
  return Object.freeze({ kind: "UNTRUSTED_DATA", sha256: sha(bytes), bytes: bytes.length,
    tools: Object.freeze([]), grants: Object.freeze([]) });
}

// Never return the inspected material, even for an unrecognized credential.
export function scanLocal(input: string) {
  if (typeof input !== "string" || input.length > 131072) throw Error("SCAN_LIMIT");
  const suspicious = /(?:api[_-]?key|password|secret|token)\s*["']?\s*[:=]\s*\S|bearer\s+\S|-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[\w-]{12,}|sk-[\w-]{12,}/i.test(input);
  return Object.freeze({ finding: suspicious ? "REDACTED" : "NO_KNOWN_PATTERN", exportAllowed: false });
}

// Compare independent, trusted expected digest to the actual readback.
export function verifyArtifact(expected: string, observed: Uint8Array | null) {
  if (!/^[a-f0-9]{64}$/.test(expected) || !(observed instanceof Uint8Array) || !observed.length)
    return "UNPROVEN";
  return sha(observed) === expected ? "VERIFIED" : "MISMATCH";
}
