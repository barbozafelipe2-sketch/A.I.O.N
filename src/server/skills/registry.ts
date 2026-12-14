import { createHash } from "node:crypto";
import { z } from "zod";
import manifest from "../../../skills/manifest.json";

const skillId = z.string().max(96).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const gitSha = z.string().regex(/^[a-f0-9]{40}$/);
const pinSchema = z.object({
  repository: z.literal("barbozafelipe2-sketch/skill"),
  revision: gitSha,
  path: z.string().max(260).regex(/^skills\/(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)+SKILL\.md$/),
  blobSha: gitSha,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  version: z.string().max(48).regex(/^[0-9]+(?:\.[0-9]+){1,2}$/).nullable(),
}).strict();

const common = {
  id: skillId,
  title: z.string().min(1).max(120),
  source: pinSchema.nullable(),
};

const registrySchema = z.object({
  schemaVersion: z.literal(1),
  blueprint: z.object({
    documentId: z.literal("10cX74komZwznyKc2EQlDMCnwbUymMzvAv-N8TSDjpfY"),
    chapter: z.literal(14),
  }).strict(),
  entries: z.array(z.discriminatedUnion("group", [
    z.object({
      ...common,
      group: z.literal("CORE"),
      essential: z.boolean(),
      originStatus: z.literal("UNVERIFIED"),
    }).strict(),
    z.object({
      ...common,
      group: z.literal("SUPPLEMENT"),
      essential: z.literal(false),
      originStatus: z.enum(["TESTED", "DOCUMENTED"]),
      category: z.string().min(1).max(100),
    }).strict(),
  ])).min(1).max(256),
}).strict();

type ManifestEntry = z.infer<typeof registrySchema>["entries"][number];
type Pin = Readonly<z.infer<typeof pinSchema>>;
export type SkillRecord = Readonly<Omit<ManifestEntry, "source"> & {
  category?: string;
  source: Pin | null;
  homologation: "PENDING";
  executionEnabled: false;
  grantedPermissions: readonly never[];
}>;

/**
 * Catalog metadata is not an authorization surface. A cited origin test, even
 * with byte-verified source, never authorizes loading prompts or running code.
 */
export function createSkillRegistry(input: unknown = manifest) {
  const parsed = registrySchema.parse(input);
  const byId = new Map<string, SkillRecord>();
  const pins = new Set<string>();
  const noGrants: readonly never[] = Object.freeze([]);
  for (const entry of parsed.entries) {
    if (byId.has(entry.id)) throw new Error("SKILL_ID_DUPLICATE");
    const pin = entry.source;
    if (pin) {
      const key = [pin.repository, pin.revision, pin.path].join(":");
      if (pins.has(key)) throw new Error("SKILL_PIN_DUPLICATE");
      pins.add(key);
    }
    const record: SkillRecord = Object.freeze({
      ...entry,
      source: pin ? Object.freeze({ ...pin }) : null,
      homologation: "PENDING",
      executionEnabled: false,
      grantedPermissions: noGrants,
    });
    byId.set(entry.id, record);
  }
  const all = Object.freeze([...byId.values()]);
  return Object.freeze({
    list: () => all,
    get: (id: string) => byId.get(id),
  });
}

/** Compare reviewed origin bytes without interpreting or returning the content. */
export function matchesSkillSourceHash(record: SkillRecord, bytes: Uint8Array): boolean {
  const pin = record.source;
  if (!pin || bytes.byteLength === 0 || bytes.byteLength > 128 * 1024) return false;
  const gitBlob = createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return gitBlob === pin.blobSha && sha256 === pin.sha256;
}
