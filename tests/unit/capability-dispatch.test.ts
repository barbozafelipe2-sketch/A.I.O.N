import { describe, expect, it } from "vitest";
import {
  buildDriveTokenProvider,
  dispatchCapabilityJob,
  type CapabilityComposers,
} from "../../src/server/artifacts/capability-dispatch";
import type { Gate } from "../../src/server/artifacts/capabilities";
import { TransportRunner } from "../../src/server/coding/netlify-runner";
import type { ImageSlot } from "../../src/server/media/image";
import type { Runtime } from "../../src/server/http/runtime";
import type { AuthPool } from "../../src/server/auth/identity";

const owner = "11111111-1111-4111-8111-111111111111";
const other = "99999999-9999-4999-8999-999999999999";
const operation = "22222222-2222-4222-8222-222222222222";
const artifactId = "33333333-3333-4333-8333-333333333333";
const sha256 = "a".repeat(64);
const base = { owner, operation, deadline: Date.now() + 60_000, ceiling: 0 };

const openGate: Gate = {
  authorizeOnce: async () => true,
  reconcile: async () => undefined,
};

const fakeSlot: ImageSlot = {
  ...openGate,
  approvedSlot: "img-model",
  readOriginal: async () => new Uint8Array(0),
  generate: async () => new Uint8Array([1, 2, 3]),
  decodeAndSanitize: async (data) => data,
};

const nullComposers: CapabilityComposers = {
  image: () => null,
  runner: () => null,
  drive: () => null,
};

function rtWithPool(): Runtime {
  return { authPool: {} as AuthPool, config: {} } as unknown as Runtime;
}

describe("capability job dispatch (Fase 07 integration)", () => {
  it("refuses a job whose owner is not the authenticated principal", async () => {
    const composers: CapabilityComposers = {
      image: () => { throw Error("MUST_NOT_COMPOSE"); },
      runner: () => { throw Error("MUST_NOT_COMPOSE"); },
      drive: () => { throw Error("MUST_NOT_COMPOSE"); },
    };
    await expect(dispatchCapabilityJob(
      { rt: rtWithPool(), userId: owner, sessionId: "s", composers },
      { ...base, owner: other, kind: "image", slot: "img-model", prompt: "um gato" },
      new AbortController().signal,
    )).rejects.toThrow("CAPABILITY_OWNER_MISMATCH");
  });

  it("surfaces IMAGE_DISABLED when the image slot is not composed", async () => {
    await expect(dispatchCapabilityJob(
      { rt: rtWithPool(), userId: owner, sessionId: "s", composers: nullComposers },
      { ...base, kind: "image", slot: "img-model", prompt: "um gato" },
      new AbortController().signal,
    )).rejects.toThrow("IMAGE_DISABLED");
  });

  it("runs an image job through the composed slot and returns its bytes", async () => {
    const composers: CapabilityComposers = { ...nullComposers, image: () => fakeSlot };
    const result = await dispatchCapabilityJob(
      { rt: rtWithPool(), userId: owner, sessionId: "s", composers },
      { ...base, kind: "image", slot: "img-model", prompt: "um gato" },
      new AbortController().signal,
    );
    expect(result).toEqual({ kind: "image", bytes: new Uint8Array([1, 2, 3]) });
  });

  it("surfaces RUNNER_DISABLED for hosted artifact jobs without an explicitly injected runner", async () => {
    await expect(dispatchCapabilityJob(
      { rt: rtWithPool(), userId: owner, sessionId: "s" },
      {
        ...base, kind: "runner", objective: "ajustar o módulo", repo: "acme/app",
        baseSha: "b".repeat(40), branch: "aion/ajuste", files: ["src/a.ts"], actions: ["open-pr"],
      },
      new AbortController().signal,
    )).rejects.toThrow("RUNNER_DISABLED");
  });

  it("runs a runner job through a composed adapter and returns the verified receipt", async () => {
    const calls: string[] = [];
    const adapter = new TransportRunner(
      { repository: "dono/repo", allowedFiles: ["src/a.ts"], isolated: true, temporaryCredentials: true, restrictedNetwork: true },
      openGate,
      {
        providerSpendCeilingEnforced:true,
        createRun: async () => { calls.push("create"); return { jobId: "fixture-runner-job", pullRequest: 7 }; },
        cancelRun: async () => undefined,
        inspectPullRequest: async () => ({
          repo: "dono/repo", branch: "aion/ajuste", baseSha: "b".repeat(40), merged: false,
          sha: "c".repeat(40), files: ["src/a.ts"], diff: "diff --git a/src/a.ts", complete: true, checks: "PASSED",
        }),
        reviewCommit: async () => "APPROVED" as const,
      },
    );
    const composers: CapabilityComposers = { ...nullComposers, runner: () => adapter };
    const result = await dispatchCapabilityJob(
      { rt: rtWithPool(), userId: owner, sessionId: "s", composers },
      {
        ...base, kind: "runner", objective: "ajustar o módulo", repo: "dono/repo",
        baseSha: "b".repeat(40), branch: "aion/ajuste", files: ["src/a.ts"], actions: ["edit", "check", "open-pr"],
      },
      new AbortController().signal,
    );
    expect(result.kind).toBe("runner");
    if (result.kind !== "runner") throw Error("expected a runner result");
    expect(result.value).toMatchObject({ pr: 7, sha: "c".repeat(40), checks: "PASSED", review: "APPROVED" });
    expect(result.value.diffHash).toMatch(/^[0-9a-f]{64}$/);
    expect(calls).toEqual(["create"]);
  });

  it("surfaces DRIVE_DISABLED when delivery is not composed", async () => {
    await expect(dispatchCapabilityJob(
      { rt: rtWithPool(), userId: owner, sessionId: "s", composers: nullComposers, driveTokenProvider: null },
      { ...base, kind: "drive", folder: "folder-1", artifactId, sha256 },
      new AbortController().signal,
    )).rejects.toThrow("DRIVE_DISABLED");
  });

  it("builds no Drive token provider without the OAuth foundation configured", () => {
    expect(buildDriveTokenProvider(rtWithPool(), "s", owner)).toBeNull();
    const bare = { config: {} } as unknown as Runtime;
    expect(buildDriveTokenProvider(bare, "s", owner)).toBeNull();
  });

  it("rejects a malformed job before any dispatch", async () => {
    await expect(dispatchCapabilityJob(
      { rt: rtWithPool(), userId: owner, sessionId: "s", composers: nullComposers },
      { kind: "image" },
      new AbortController().signal,
    )).rejects.toThrow();
  });
});
