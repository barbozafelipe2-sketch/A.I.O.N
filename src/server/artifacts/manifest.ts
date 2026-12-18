import { createHash } from "node:crypto";

// Metadata projection is not byte verification or download authorization.
// The delivery path must authenticate access and measure content independently.

export type ArtifactKind =
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "zip"
  | "csv"
  | "json"
  | "html"
  | "png"
  | "jpeg";

export const ARTIFACT_MIME: Readonly<Record<ArtifactKind, string>> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
  csv: "text/csv",
  json: "application/json",
  html: "text/html",
  png: "image/png",
  jpeg: "image/jpeg",
};

export const ARTIFACT_EXTENSION: Readonly<Record<ArtifactKind, string>> = {
  pdf: ".pdf",
  docx: ".docx",
  xlsx: ".xlsx",
  pptx: ".pptx",
  zip: ".zip",
  csv: ".csv",
  json: ".json",
  html: ".html",
  png: ".png",
  jpeg: ".jpg",
};

// PROPOSTA local deste contrato, nao homologada: teto unico por artefato.
// Ajustar por kind exige decisao do proprietario e evidencia da Fase 00.
export const MAX_ARTIFACT_SIZE_BYTES = 25 * 1024 * 1024;

export type ArtifactManifestEntry = Readonly<{
  id: string;
  name: string;
  kind: ArtifactKind;
  mime: string;
  sizeBytes: number;
  sha256: string;
  taskRef: string;
}>;

export type ArtifactDeliverable = Readonly<{
  id: string;
  name: string;
  kind: ArtifactKind;
  mime: string;
  sizeBytes: number;
  sha256: string;
}>;

export type ArtifactManifestResult = Readonly<{
  entries: readonly ArtifactManifestEntry[];
  rejected: readonly Readonly<{ index: number; reasons: readonly string[] }>[];
  conflicts: readonly Readonly<{ id: string; hashes: readonly string[] }>[];
  deliverables: readonly ArtifactDeliverable[];
  manifestError?: "MANIFEST_INVALID" | "MANIFEST_LIMIT_EXCEEDED";
}>;

export const MAX_ARTIFACT_MANIFEST_ENTRIES = 256;
const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const KINDS: readonly string[] = ["pdf", "docx", "xlsx", "pptx", "zip", "csv", "json", "html", "png", "jpeg"];

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return null;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

function validFileName(name: string, kind: ArtifactKind): boolean {
  // Bare file name only: no directories, no traversal, no hidden dotfiles,
  // and a non-empty stem before the canonical extension.
  if (name.includes("/") || name.includes("\\") || name.startsWith(".")) return false;
  const lower = name.toLowerCase();
  const extensions = kind === "jpeg" ? [".jpg", ".jpeg"] : [ARTIFACT_EXTENSION[kind]];
  return extensions.some((ext) => lower.endsWith(ext) && lower.length > ext.length);
}

function parseEntry(raw: unknown): ArtifactManifestEntry | string[] {
  if (typeof raw !== "object" || raw === null) return ["ENTRY_NOT_OBJECT"];
  const row = raw as Record<string, unknown>;
  const reasons: string[] = [];

  const id = boundedText(row.id, 64);
  if (!id || !ID_PATTERN.test(id)) reasons.push("ID_INVALID");

  const kindRaw = boundedText(row.kind, 16);
  const kind = kindRaw && KINDS.includes(kindRaw) ? (kindRaw as ArtifactKind) : null;
  if (!kind) reasons.push("KIND_INVALID");

  const name = boundedText(row.name, 120);
  if (!name) reasons.push("NAME_INVALID");
  else if (kind && !validFileName(name, kind)) reasons.push("NAME_EXTENSION_MISMATCH");

  const mime = boundedText(row.mime, 120);
  if (!mime) reasons.push("MIME_INVALID");
  else if (kind && mime.toLowerCase() !== ARTIFACT_MIME[kind]) reasons.push("MIME_MISMATCH");

  const sizeBytes = row.sizeBytes;
  if (
    typeof sizeBytes !== "number" ||
    !Number.isInteger(sizeBytes) ||
    sizeBytes < 1 ||
    sizeBytes > MAX_ARTIFACT_SIZE_BYTES
  ) {
    reasons.push("SIZE_INVALID");
  }

  const sha256 = boundedText(row.sha256, 64);
  if (!sha256 || !SHA256_PATTERN.test(sha256)) reasons.push("SHA256_INVALID");

  const taskRef = boundedText(row.taskRef, 120);
  if (!taskRef) reasons.push("TASK_REF_INVALID");

  if (reasons.length || !id || !kind || !name || !mime || !sha256 || !taskRef || typeof sizeBytes !== "number") {
    return reasons.length ? reasons : ["ENTRY_INVALID"];
  }
  return { id, name, kind, mime: ARTIFACT_MIME[kind], sizeBytes, sha256, taskRef };
}

export function projectArtifactManifest(input: unknown): ArtifactManifestResult {
  const empty: ArtifactManifestResult = { entries: [], rejected: [], conflicts: [], deliverables: [] };
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ...empty, manifestError: "MANIFEST_INVALID" };
  }
  const manifest = input as Record<string, unknown>;
  if (manifest.manifestVersion !== 1 || !Array.isArray(manifest.artifacts)) {
    return { ...empty, manifestError: "MANIFEST_INVALID" };
  }
  // Do not truncate the input. Entries beyond the cap may contradict a
  // previously listed artifact, so even the prefix cannot be projected.
  if (manifest.artifacts.length > MAX_ARTIFACT_MANIFEST_ENTRIES) {
    return { ...empty, manifestError: "MANIFEST_LIMIT_EXCEEDED" };
  }

  const rejected: { index: number; reasons: readonly string[] }[] = [];
  const parsed: ArtifactManifestEntry[] = [];
  for (const [index, raw] of manifest.artifacts.entries()) {
    const result = parseEntry(raw);
    if (Array.isArray(result)) rejected.push({ index, reasons: result });
    else parsed.push(result);
  }

  // Duplicate IDs agree only if all canonical metadata agrees, including
  // task binding. Otherwise neither row may be projected for delivery.
  const signature = (entry: ArtifactManifestEntry) => JSON.stringify([
    entry.id, entry.sha256, entry.sizeBytes, entry.name, entry.kind, entry.mime, entry.taskRef,
  ]);
  const variantsById = new Map<string, Map<string, ArtifactManifestEntry>>();
  for (const entry of parsed) {
    const variants = variantsById.get(entry.id) ?? new Map<string, ArtifactManifestEntry>();
    variants.set(signature(entry), entry);
    variantsById.set(entry.id, variants);
  }
  const conflicts: { id: string; hashes: readonly string[] }[] = [];
  const conflictedIds = new Set<string>();
  const entries: ArtifactManifestEntry[] = [];
  for (const [id, variants] of variantsById) {
    const items = [...variants.values()];
    entries.push(...items);
    if (items.length > 1) {
      conflictedIds.add(id);
      conflicts.push({ id, hashes: [...new Set(items.map((entry) => entry.sha256))].sort() });
    }
  }
  conflicts.sort((a, b) => a.id.localeCompare(b.id));

  entries.sort((a, b) => a.id.localeCompare(b.id));

  const deliverables: ArtifactDeliverable[] = entries
    .filter((entry) => !conflictedIds.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      mime: entry.mime,
      sizeBytes: entry.sizeBytes,
      sha256: entry.sha256,
    }));

  return { entries, rejected, conflicts, deliverables };
}


/** Verifies already-read bytes and an independently detected MIME value.
 * Does not infer MIME, read storage, or grant access to this artifact. */
export function verifyArtifactBytes(
  untrustedEntry: unknown,
  bytes: Uint8Array,
  observedMime: string,
): Readonly<{ verified: boolean; reasons: readonly string[] }> {
  const entry = parseEntry(untrustedEntry);
  if (Array.isArray(entry)) return { verified: false, reasons: entry };
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== entry.sizeBytes) {
    return { verified: false, reasons: ["BYTE_SIZE_MISMATCH"] };
  }
  if (observedMime !== entry.mime) return { verified: false, reasons: ["OBSERVED_MIME_MISMATCH"] };
  if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
    return { verified: false, reasons: ["CONTENT_HASH_MISMATCH"] };
  }
  return { verified: true, reasons: [] };
}
