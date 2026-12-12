import { describe, expect, it } from "vitest";
import {
  InMemoryJournal,
  journalEventKey,
  verifyEntryHash,
} from "@server/journal/journal.js";

const T0 = 1_700_000_000_000;

describe("DurableJournal in-memory implementation (F01-T09 support)", () => {
  it("intent → receipt roundtrip with deterministic event keys", async () => {
    const journal = new InMemoryJournal();
    const intent = await journal.appendIntent({
      operationId: "op_1", attemptNo: 1, maxCostMicrousd: 10_000,
      metadata: { tool: "model.call" }, recordedAt: T0,
    });
    expect(intent.eventKey).toBe(journalEventKey("INTENT", "op_1", 1));
    expect(intent.eventKey).toBe("intent:op_1:1");
    expect(intent.state).toBe("RECORDED");
    const receipt = await journal.appendReceipt({
      operationId: "op_1", attemptNo: 1, state: "CONFIRMED",
      metadata: { costMicrousd: 10 }, recordedAt: T0 + 1,
    });
    expect(receipt.eventKey).toBe("receipt:op_1:1");
    // The receipt inherits the intent's authorized ceiling.
    expect(receipt.maxCostMicrousd).toBe(10_000);
    const fetched = await journal.getIntent("op_1", 1);
    expect(fetched?.eventKey).toBe(intent.eventKey);
    const all = await journal.listSince(0);
    expect(all.map((e) => e.kind)).toEqual(["INTENT", "RECEIPT"]);
    const later = await journal.listSince(T0 + 1);
    expect(later.map((e) => e.kind)).toEqual(["RECEIPT"]);
  });

  it("duplicate appends are idempotent (same eventKey, one entry)", async () => {
    const journal = new InMemoryJournal();
    const a = await journal.appendIntent({
      operationId: "op_1", attemptNo: 1, maxCostMicrousd: 5, recordedAt: T0,
    });
    const b = await journal.appendIntent({
      operationId: "op_1", attemptNo: 1, maxCostMicrousd: 5, recordedAt: T0 + 5,
    });
    expect(b.eventKey).toBe(a.eventKey);
    expect(b.recordedAt).toBe(a.recordedAt); // original entry returned
    expect(await journal.listSince(0)).toHaveLength(1);
  });

  it("integrity hash detects tampering", async () => {
    const journal = new InMemoryJournal();
    const entry = await journal.appendIntent({
      operationId: "op_1", attemptNo: 1, maxCostMicrousd: 10,
      metadata: { amount: 10 }, recordedAt: T0,
    });
    expect(verifyEntryHash(entry)).toBe(true);
    const tampered = { ...entry, metadata: { amount: 99999 } };
    expect(verifyEntryHash(tampered)).toBe(false);
  });

  it("a failed journal reports failure loudly (failAppends hook)", async () => {
    const journal = new InMemoryJournal();
    journal.failAppends = true;
    await expect(
      journal.appendIntent({
        operationId: "op_1", attemptNo: 1, maxCostMicrousd: 5, recordedAt: T0,
      }),
    ).rejects.toThrow("journal unavailable");
  });
});
