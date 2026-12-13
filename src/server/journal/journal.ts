import { createHash } from "node:crypto";

/**
 * DurableJournal (Blueprint 1.0, cap. 20.6.4 / F01-04).
 *
 * Interface: appendIntent / getIntent / appendReceipt / listSince.
 * An intent is written BEFORE any paid dispatch or external effect; if the
 * journal cannot confirm the intent, the dispatch must not happen. If the
 * process dies between the network call and the receipt, the intent stays
 * UNCERTAIN and recovery reconciles by the original operation id — the
 * effect is never blindly repeated.
 *
 * Fase 00 finding (docs/homologation.md): Netlify Blobs offers no locking or
 * transactions (last-write-wins), so Blobs alone does NOT prove the
 * independence/integrity this contract requires. This file ships the
 * interface plus an in-memory implementation for tests; the production
 * backend stays BLOCKED until Fase 00 proves a store with those properties.
 * No secret is ever written to the journal.
 */

export type JournalEntryKind = "INTENT" | "RECEIPT" | "LATE_RECEIPT";
export type JournalEntryState = "RECORDED" | "CONFIRMED" | "UNCERTAIN";

export interface JournalEntry {
  eventKey: string;
  kind: JournalEntryKind;
  operationId: string;
  attemptNo: number;
  /** SHA-256 over the canonical entry content (integrity check). */
  hash: string;
  maxCostMicrousd: number;
  state: JournalEntryState;
  recordedAt: number;
  /** Safe, secret-free metadata only. */
  metadata: Record<string, string | number | boolean>;
}

export interface JournalIntentInput {
  operationId: string;
  attemptNo: number;
  maxCostMicrousd: number;
  metadata?: Record<string, string | number | boolean>;
  recordedAt: number;
}

/** A confirmed output durably staged by the trusted executor. No output text
 * or caller-supplied transport fields are accepted into this protocol. */
export type LateReceiptInput={
  operationId:string;attemptNo:number;recordedAt:number;reservationId:string;
  pricingVersion:string;actualMicrousd:number;accuracy:"ESTIMATED"|"REPORTED"|"VERIFIED";resultHash:string;
};

export interface DurableJournal {
  appendIntent(input: JournalIntentInput): Promise<JournalEntry>;
  getIntent(operationId: string, attemptNo: number): Promise<JournalEntry | null>;
  appendReceipt(input: {
    operationId: string;
    attemptNo: number;
    state: Extract<JournalEntryState, "CONFIRMED" | "UNCERTAIN">;
    metadata?: Record<string, string | number | boolean>;
    recordedAt: number;
  }): Promise<JournalEntry>;
  appendLateReceipt?(input:LateReceiptInput):Promise<JournalEntry>;
  getLateReceipt?(operationId:string,attemptNo:number):Promise<JournalEntry|null>;
  listSince(sinceMs: number): Promise<JournalEntry[]>;
}

/** Deterministic event key: the same logical attempt always maps to it. */
export function journalEventKey(
  kind: JournalEntryKind,
  operationId: string,
  attemptNo: number,
): string {
  return `${kind.toLowerCase()}:${operationId}:${attemptNo}`;
}

function entryHash(e: Omit<JournalEntry, "hash">): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        eventKey: e.eventKey,
        kind: e.kind,
        operationId: e.operationId,
        attemptNo: e.attemptNo,
        maxCostMicrousd: e.maxCostMicrousd,
        state: e.state,
        recordedAt: e.recordedAt,
        metadata: e.metadata,
      }),
    )
    .digest("hex");
}

export class InMemoryJournal implements DurableJournal {
  private entries = new Map<string, JournalEntry>();
  /** Test hook: simulate an unavailable journal backend. */
  public failAppends = false;

  async appendIntent(input: JournalIntentInput): Promise<JournalEntry> {
    if (this.failAppends) throw new Error("journal unavailable");
    const eventKey = journalEventKey("INTENT", input.operationId, input.attemptNo);
    const existing = this.entries.get(eventKey);
    if (existing) return existing; // idempotent: same attempt, same intent
    const entry: JournalEntry = {
      ...this.build("INTENT", input, "RECORDED"),
    };
    this.entries.set(eventKey, entry);
    return entry;
  }

  async getIntent(operationId: string, attemptNo: number): Promise<JournalEntry | null> {
    return this.entries.get(journalEventKey("INTENT", operationId, attemptNo)) ?? null;
  }

  async appendReceipt(input: {
    operationId: string;
    attemptNo: number;
    state: Extract<JournalEntryState, "CONFIRMED" | "UNCERTAIN">;
    metadata?: Record<string, string | number | boolean>;
    recordedAt: number;
  }): Promise<JournalEntry> {
    if (this.failAppends) throw new Error("journal unavailable");
    const eventKey = journalEventKey("RECEIPT", input.operationId, input.attemptNo);
    const existing = this.entries.get(eventKey);
    if (existing) return existing;
    const intent = await this.getIntent(input.operationId, input.attemptNo);
    const entry = this.build(
      "RECEIPT",
      {
        operationId: input.operationId,
        attemptNo: input.attemptNo,
        maxCostMicrousd: intent?.maxCostMicrousd ?? 0,
        ...(input.metadata ? { metadata: input.metadata } : {}),
        recordedAt: input.recordedAt,
      },
      input.state,
    );
    this.entries.set(eventKey, entry);
    return entry;
  }

  async listSince(sinceMs: number): Promise<JournalEntry[]> {
    return [...this.entries.values()]
      .filter((e) => e.recordedAt >= sinceMs)
      .sort((a, b) => a.recordedAt - b.recordedAt || a.eventKey.localeCompare(b.eventKey));
  }

  private build(
    kind: JournalEntryKind,
    input: JournalIntentInput,
    state: JournalEntryState,
  ): JournalEntry {
    const base: Omit<JournalEntry, "hash"> = {
      eventKey: journalEventKey(kind, input.operationId, input.attemptNo),
      kind,
      operationId: input.operationId,
      attemptNo: input.attemptNo,
      maxCostMicrousd: input.maxCostMicrousd,
      state,
      recordedAt: input.recordedAt,
      metadata: input.metadata ?? {},
    };
    return { ...base, hash: entryHash(base) };
  }
}

/** Verifies the stored integrity hash of an entry (tamper evidence). */
export function verifyEntryHash(entry: JournalEntry): boolean {
  const { hash, ...rest } = entry;
  void hash;
  return entryHash(rest) === entry.hash;
}

/** A late receipt adds proof; it never replaces the original uncertainty. */
export function validLateReceipt(late:JournalEntry,uncertain:JournalEntry,intent:JournalEntry):boolean{
  const {metadata:m}=late;
  return [late,uncertain,intent].every(e=>verifyEntryHash(e)&&e.eventKey===journalEventKey(e.kind,e.operationId,e.attemptNo)
    &&e.operationId===intent.operationId&&e.attemptNo===intent.attemptNo&&e.maxCostMicrousd===intent.maxCostMicrousd)
    &&intent.kind==="INTENT"&&intent.state==="RECORDED"
    &&uncertain.kind==="RECEIPT"&&uncertain.state==="UNCERTAIN"
    &&late.kind==="LATE_RECEIPT"&&late.state==="CONFIRMED"
    &&m.uncertainReceiptHash===uncertain.hash&&m.intentHash===intent.hash
    &&intent.recordedAt<=uncertain.recordedAt&&uncertain.recordedAt<=late.recordedAt
    &&typeof m.reservationId==="string"&&m.reservationId.length>0
    &&m.reservationId===intent.metadata.reservationId&&m.reservationId===uncertain.metadata.reservationId
    &&typeof m.pricingVersion==="string"&&m.pricingVersion.length>0
    &&m.pricingVersion===intent.metadata.pricingVersion&&m.pricingVersion===uncertain.metadata.pricingVersion
    &&typeof m.resultHash==="string"&&/^[a-f0-9]{64}$/.test(m.resultHash)
    &&typeof m.actualMicrousd==="number"&&Number.isSafeInteger(m.actualMicrousd)&&m.actualMicrousd>=0
    &&(m.accuracy==="ESTIMATED"||m.accuracy==="REPORTED"||m.accuracy==="VERIFIED");
}
