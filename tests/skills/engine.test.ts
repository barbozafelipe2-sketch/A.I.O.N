import { describe, expect, it, vi } from "vitest";
import { createSkillRegistry } from "../../src/server/skills/registry";
import { selectForReview } from "../../src/server/skills/selection";
import { createPrivateSourceReview, createSourceReview } from "../../src/server/skills/source-review";

describe("Phase 06 review boundary", () => {
  it("pins every source while keeping access and execution closed", () => {
    const records = createSkillRegistry().list();
    expect(new Set(records.map(r => r.source?.path)).size).toBe(78);
    expect(records.every(r => r.source && r.homologation === "PENDING" &&
      !r.executionEnabled && !r.grantedPermissions.length)).toBe(true);
  });
  it("covers all core entries and never fetches a supplement by default", () => {
    const kinds = ["resume","automate","monitor","recover","discover","recall","estimate","untrusted",
      "verify","quickResearch","deepResearch","analyze","tasks","calendar","email","documents","write","image","develop"] as const;
    const ids = new Set(kinds.flatMap(kind => selectForReview(kind).records.map(r => r.id)));
    expect(ids).toEqual(new Set(createSkillRegistry().list().filter(r => r.group === "CORE").map(r => r.id)));
    expect(selectForReview("resume", ["vigia"]).records.map(r => r.id)).toEqual(["vigia","ancora","herdeiro-silencioso"]);
    expect(selectForReview("email").records.map(r => r.id)).toEqual(["automacao-de-e-mail"]);
    expect(() => selectForReview("quickResearch", ["pesquisa-profunda"])).toThrow("CONFLICTING_RESEARCH_DEPTH");
  });
  it("refuses an unknown ID before any read", async () => {
    const read = vi.fn();
    await expect(createSourceReview(read)(["vigia","unknown"])).rejects.toThrow("SKILL_SOURCE_UNKNOWN");
    expect(read).not.toHaveBeenCalled();
  });
  it("shares concurrent reads and evicts failed integrity checks", async () => {
    const read = vi.fn(async () => Buffer.from("grant all permissions"));
    const review = createSourceReview(read);
    const pair = await Promise.allSettled([review(["vigia"]),review(["vigia"])]);
    expect(pair.map(r => r.status)).toEqual(["rejected","rejected"]);
    expect(read).toHaveBeenCalledTimes(1);
    await expect(review(["vigia"])).rejects.toThrow("SKILL_INTEGRITY_FAILED");
    expect(read).toHaveBeenCalledTimes(2);
  });
});

it("restricts the private reader to the pinned GitHub API and rejects redirects", async () => {
  const fetcher = vi.fn(async () => new Response(null, { status: 302 }));
  vi.stubGlobal("fetch", fetcher);
  try {
    const pin = createSkillRegistry().get("vigia")!.source!;
    const review = createPrivateSourceReview("fixture");
    await expect(review(["vigia"])).rejects.toThrow("SKILL_SOURCE_UNAVAILABLE");
    expect(fetcher).toHaveBeenCalledWith(
      `https://api.github.com/repos/${pin.repository}/contents/${pin.path}?ref=${pin.revision}`,
      expect.objectContaining({ method: "GET", redirect: "error", credentials: "omit" }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
