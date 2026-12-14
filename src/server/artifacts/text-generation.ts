import { createHash } from "node:crypto";
import { ARTIFACT_MIME, MAX_ARTIFACT_SIZE_BYTES, projectArtifactManifest, type ArtifactManifestEntry } from "./manifest.js";

const MAX_COLUMNS = 64;
const MAX_ROWS = 10_000;
const MAX_STRING_CHARS = 32_768;
const MAX_JSON_DEPTH = 32;
const MAX_JSON_NODES = 100_000;

export type TextCell = string | number | boolean | null;
type Identity = { id: string; name: string; taskRef: string };
type Result =
  | { ok: true; artifact: { entry: ArtifactManifestEntry; content: string } }
  | { ok: false; reasons: readonly string[] };

class BuildFailure extends Error {}

class BoundedText {
  private readonly parts: string[] = [];
  private size = 0;
  append(value: string) {
    const next = this.size + Buffer.byteLength(value, "utf8");
    if (next > MAX_ARTIFACT_SIZE_BYTES) throw new BuildFailure("OUTPUT_SIZE_EXCEEDED");
    if (value) this.parts.push(value);
    this.size = next;
  }
  finish() {
    return { content: this.parts.join(""), sizeBytes: this.size };
  }
}

function build(kind: "csv" | "json", identity: Identity, write: (out: BoundedText) => void): Result {
  const out = new BoundedText();
  try {
    write(out);
  } catch (error) {
    if (error instanceof BuildFailure) return { ok: false, reasons: [error.message] };
    throw error;
  }
  const { content, sizeBytes } = out.finish();
  const manifest = projectArtifactManifest({ manifestVersion: 1, artifacts: [{
    id: identity.id, name: identity.name, taskRef: identity.taskRef, kind, mime: ARTIFACT_MIME[kind],
    sizeBytes, sha256: createHash("sha256").update(content, "utf8").digest("hex"),
  }] });
  const entry = manifest.deliverables.length === 1 ? manifest.entries[0] : undefined;
  return entry ? { ok: true, artifact: { entry, content } } : { ok: false, reasons: ["MANIFEST_REJECTED"] };
}

function csvCell(value: unknown): string {
  if (value === null) return "";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value !== "string" || value.length > MAX_STRING_CHARS) throw new BuildFailure("CELL_INVALID");
  // Quoting alone does not prevent spreadsheet software from interpreting
  // leading operators. Reject those text cells; do not alter their content.
  if (/^[\s\p{Cf}]*[=+@-]/u.test(value) || /^[\t\r\n]/.test(value)) {
    throw new BuildFailure("CSV_FORMULA_LIKE_TEXT");
  }
  for (const character of value) {
    const code = character.charCodeAt(0);
    if ((code < 32 && code !== 10 && code !== 13) || code === 127) throw new BuildFailure("CELL_INVALID");
  }
  return /[",\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}

export function generateCsvArtifact(input: Identity & {
  columns: readonly string[];
  rows: readonly (readonly TextCell[])[];
}): Result {
  return build("csv", input, out => {
    if (!Array.isArray(input.columns) || input.columns.length < 1 || input.columns.length > MAX_COLUMNS) {
      throw new BuildFailure("COLUMNS_INVALID");
    }
    if (!Array.isArray(input.rows) || input.rows.length > MAX_ROWS) throw new BuildFailure("ROWS_INVALID");
    for (const value of input.columns) {
      if (typeof value !== "string" || !value.trim() || /[\t\r\n]/.test(value)) {
        throw new BuildFailure("COLUMN_NAME_INVALID");
      }
    }
    const line = (values: readonly unknown[]) => {
      for (let i = 0; i < values.length; i++) {
        if (i > 0) out.append(",");
        out.append(csvCell(values[i]));
      }
      out.append("\r\n");
    };
    line(input.columns);
    for (const row of input.rows) {
      if (!Array.isArray(row) || row.length !== input.columns.length) throw new BuildFailure("ROW_WIDTH_MISMATCH");
      line(row);
    }
  });
}

/** Serialize plain JSON data in stable key order, with no hooks or implicit
 * object conversions. Keep only bytes within the manifest cap. */
export function generateJsonArtifact(input: Identity & { value: unknown }): Result {
  return build("json", input, out => {
    const active = new Set<object>();
    let nodes = 0;
    const string = (value: string) => {
      if (value.length > MAX_STRING_CHARS) throw new BuildFailure("JSON_STRING_EXCEEDED");
      out.append(JSON.stringify(value));
    };
    const visit = (value: unknown, depth: number) => {
      if (depth > MAX_JSON_DEPTH) throw new BuildFailure("JSON_DEPTH_EXCEEDED");
      if (++nodes > MAX_JSON_NODES) throw new BuildFailure("JSON_NODES_EXCEEDED");
      if (typeof value === "string") return string(value);
      if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
        return out.append(JSON.stringify(value));
      }
      if (typeof value !== "object" || active.has(value)) throw new BuildFailure("JSON_INVALID");

      const array = Array.isArray(value);
      const proto = Object.getPrototypeOf(value);
      if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
        throw new BuildFailure("JSON_INVALID");
      }
      if (array && value.length > MAX_JSON_NODES - nodes) throw new BuildFailure("JSON_NODES_EXCEEDED");
      const keys = Reflect.ownKeys(value);
      if (keys.length > MAX_JSON_NODES - nodes + (array ? 1 : 0)) throw new BuildFailure("JSON_NODES_EXCEEDED");
      if (array && keys.length !== value.length + 1) throw new BuildFailure("JSON_INVALID");
      if (keys.some(key => typeof key !== "string")) throw new BuildFailure("JSON_INVALID");
      const ordered = array ? Array.from({ length: value.length }, (_, i) => String(i)) : (keys as string[]).sort();
      active.add(value);
      out.append(array ? "[" : "{");
      for (let i = 0; i < ordered.length; i++) {
        const key = ordered[i]!;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) throw new BuildFailure("JSON_INVALID");
        if (i > 0) out.append(",");
        if (!array) {
          string(key);
          out.append(":");
        }
        visit(descriptor.value, depth + 1);
      }
      out.append(array ? "]" : "}");
      active.delete(value);
    };
    visit(input.value, 0);
    out.append("\n");
  });
}

export const CHAT_EXPORT_TEXT_LIMIT = 450_000;

/** This flat, trusted chat-export envelope is not the general JSON API.
 * The final text must also fit the verifier's extracted-text ceiling. */
export function generateChatJsonArtifact(input: Identity & {
  messageId: string;
  text: string;
}): Result {
  return build("json", input, out => {
    if (typeof input.messageId !== "string" || input.messageId.length > 64 ||
        typeof input.text !== "string" || input.text.length > CHAT_EXPORT_TEXT_LIMIT)
      throw new BuildFailure("CHAT_EXPORT_LIMIT");
    const content = JSON.stringify({messageId: input.messageId, text: input.text}) + "\n";
    if (content.length > 500_000) throw new BuildFailure("CHAT_EXPORT_LIMIT");
    out.append(content);
  });
}
