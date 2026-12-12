import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const esbuild = require(process.env.AION_TEST_ESBUILD_PACKAGE ?? "esbuild");
const built = await esbuild.build({
  stdin: {
    contents: [
      'export { createLocalOperationPolicy } from "../../src/server/chat/operation-policy.ts";',
      'export { BudgetLedger } from "../../src/server/budget/ledger.ts";',
      'export { InMemoryJournal } from "../../src/server/journal/journal.ts";',
    ].join("\n"),
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
  },
  bundle: true, write: false, platform: "node", format: "esm",
});
const { createLocalOperationPolicy, BudgetLedger, InMemoryJournal } =
  await import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64"));

const now = Date.parse("2026-12-12T15:48:00Z");
const input = { principal: { userId: "u1", status: "ACTIVE" }, operation: { userId: "u1", id: "fixture-op" },
  fixture: "CONFIRMED_COST", now };
const make = (limitMicrousd = 200) => {
  const ledger = new BudgetLedger({ dailyLimitMicrousd: limitMicrousd, monthlyLimitMicrousd: limitMicrousd, missionLimitMicrousd: limitMicrousd });
  const journal = new InMemoryJournal();
  const open = () => createLocalOperationPolicy({ ledger, journal });
  return { ledger, journal, open };
};

test("grants, budget, and journal barriers prevent a synthetic attempt", async () => {
  const { ledger, journal, open } = make(90);
  const run = open();
  await assert.rejects(run({ ...input, operation: { ...input.operation, userId: "other" } }), { code: "NOT_FOUND" });
  await assert.rejects(run(input), { code: "DISPATCH_DISABLED" });
  await ledger.setDispatchEnabled("u1", true, "fixture-owner", "test", now);
  await assert.rejects(run(input), { code: "INSUFFICIENT_BUDGET" });
  assert.equal((await journal.listSince(0)).length, 0);

  const available = make();
  await available.ledger.setDispatchEnabled("u1", true, "fixture-owner", "test", now);
  available.journal.failAppends = true;
  await assert.rejects(available.open()(input), /journal unavailable/);
  assert.equal((await available.ledger.bucketSnapshot("u1", null, now))[0].reservedMicrousd, 0);
});

test("the local gate collapses concurrent requests; a confirmed cost settles once", async () => {
  const { ledger, journal, open } = make();
  await ledger.setDispatchEnabled("u1", true, "fixture-owner", "test", now);
  const run = open();
  const results = await Promise.all([run(input), run(input)]);
  assert.deepEqual(results.map(r => r.kind).sort(), ["RECONCILE_ONLY", "RECORDED"]);
  assert.equal((await open()(input)).kind, "RECONCILE_ONLY");
  assert.equal((await ledger.bucketSnapshot("u1", null, now))[0].spentMicrousd, 35);
  assert.deepEqual((await journal.listSince(0)).map(e => e.kind), ["INTENT", "RECEIPT"]);
});

test("uncertain cost keeps its reserve and cannot trigger another attempt", async () => {
  const { ledger, journal, open } = make();
  await ledger.setDispatchEnabled("u1", true, "fixture-owner", "test", now);
  const initial = await open()({ ...input, fixture: "UNKNOWN_COST" });
  assert.equal(initial.outcome.status, "UNCERTAIN");
  assert.equal((await open()(input)).kind, "RECONCILE_ONLY");
  assert.equal((await journal.listSince(0)).filter(x => x.state === "UNCERTAIN").length, 1);
  const [bucket] = await ledger.bucketSnapshot("u1", null, now);
  assert.deepEqual([bucket.reservedMicrousd, bucket.spentMicrousd], [100, 0]);
});

test("intent without a receipt already requires reconciliation", async () => {
  const { ledger, journal, open } = make();
  await ledger.setDispatchEnabled("u1", true, "fixture-owner", "test", now);
  await journal.appendIntent({ operationId: JSON.stringify(["u1", "fixture-op"]), attemptNo: 1, maxCostMicrousd: 100, recordedAt: now });
  assert.deepEqual(await open()(input), { kind: "RECONCILE_ONLY" });
  assert.deepEqual((await journal.listSince(0)).map(e => e.kind), ["INTENT"]);
});
