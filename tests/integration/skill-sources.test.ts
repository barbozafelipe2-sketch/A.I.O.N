import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSkillRegistry } from "../../src/server/skills/registry";
import { createSourceReview } from "../../src/server/skills/source-review";

// Opt-in offline verification against a checkout of Olympus at the pinned SHA.
// No instructions are interpreted or sent to a model.
const root = process.env.AION_OLYMPUS_CHECKOUT;
const records = createSkillRegistry().list();
it.runIf(root).each(records)("checks $id cold, warm and modified", async record => {
  const pin = record.source!;
  const bytes = await readFile(join(root!, pin.path));
  const review = createSourceReview(async requested => {
    expect(requested).toEqual(pin);
    return bytes;
  });
  const cold = await review([record.id]);
  expect(cold).toMatchObject({ reads: 1, bytesRead: bytes.length, executionEnabled: false,
    proofs: [{ id: record.id, revision: pin.revision, sha256: pin.sha256, bytes: bytes.length }] });
  expect(await review([record.id])).toEqual({ ...cold, reads: 0, bytesRead: 0 });
  const changed = Buffer.from(bytes);
  changed[0] = changed[0]! ^ 1;
  await expect(createSourceReview(async () => changed)([record.id])).rejects.toThrow("SKILL_INTEGRITY_FAILED");
});
