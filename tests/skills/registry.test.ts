import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import manifest from "../../skills/manifest.json";
import { createSkillRegistry, matchesSkillSourceHash } from "../../src/server/skills/registry";

describe("AION read-only skill registry", () => {
  it("retains all core skills and reports unchanged origin statuses without homologation", () => {
    const registry = createSkillRegistry();
    const all = registry.list();
    expect(all).toHaveLength(78);
    expect(new Set(all.map((record) => record.id)).size).toBe(78);
    expect(all.filter(({ group }) => group === "CORE")).toHaveLength(30);
    expect(all.filter(({ group, originStatus }) => group === "SUPPLEMENT" && originStatus === "TESTED")).toHaveLength(40);
    expect(all.filter(({ group, originStatus }) => group === "SUPPLEMENT" && originStatus === "DOCUMENTED")).toHaveLength(8);
    expect(all.filter(({ essential }) => essential).map(({ id }) => id).sort()).toEqual([
      "ancora", "automatizador-seguro", "guardiao-de-segredo",
      "prompt-injection-defense", "protecao-de-orcamento-e-quotas", "prova-de-execucao", "vigia",
    ]);
    expect(all.filter(({ essential, source }) => essential && !!source)).toHaveLength(7);
    expect(all.every(({ executionEnabled, homologation, grantedPermissions }) =>
      !executionEnabled && homologation === "PENDING" && grantedPermissions.length === 0)).toBe(true);
    expect(registry.get("VIGIA")).toBeUndefined();
    expect(Object.isFrozen(all)).toBe(true);
    expect(Object.isFrozen(registry.get("vigia")?.source)).toBe(true);
  });

  it("rejects duplicate identities and external configuration that tries to grant execution", () => {
    const entry = manifest.entries[0]!;
    expect(() => createSkillRegistry({ ...manifest, entries: [entry, entry] })).toThrow("SKILL_ID_DUPLICATE");
    expect(() => createSkillRegistry({ ...manifest, entries: [{ ...entry, executionEnabled: true }] })).toThrow();
    expect(() => createSkillRegistry({ ...manifest, entries: [{ ...entry, grantedPermissions: ["github.write"] }] })).toThrow();
    expect(() => createSkillRegistry({ ...manifest, entries: [{ ...entry, homologation: "APPROVED" }] })).toThrow();
  });

  it("requires immutable allowlisted source pins, rejecting untrusted paths and moving revisions", () => {
    const entry = manifest.entries[0]!;
    const validPin = entry.source!;
    for (const changes of [
      { repository: "another-owner/skill" }, { revision: "main" },
      { path: "skills/../unreviewed/SKILL.md" }, { sha256: "placeholder" },
    ]) {
      expect(() => createSkillRegistry({ ...manifest, entries: [{ ...entry, source: { ...validPin, ...changes } }] })).toThrow();
    }
    expect(() => createSkillRegistry({ ...manifest, entries: [entry, { ...entry, id: "alias" }] })).toThrow("SKILL_PIN_DUPLICATE");
  });

  it("compares raw pinned bytes; a tampered or unpinned source does not match", () => {
    const entry = manifest.entries[0]!;
    const bytes = Buffer.from("synthetic metadata fixture\n", "utf8");
    const blobSha = createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const record = createSkillRegistry({
      ...manifest,
      entries: [{ ...entry, source: { ...entry.source, blobSha, sha256 } }],
    }).get(entry.id)!;
    expect(matchesSkillSourceHash(record, bytes)).toBe(true);
    expect(matchesSkillSourceHash(record, Buffer.from("synthetic Metadata fixture\n"))).toBe(false);
    expect(matchesSkillSourceHash({ ...record, source: null }, bytes)).toBe(false);
    expect(matchesSkillSourceHash(record, new Uint8Array(128 * 1024 + 1))).toBe(false);
    expect(record.executionEnabled).toBe(false);
  });
});
