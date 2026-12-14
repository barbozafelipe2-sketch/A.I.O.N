import { createHash } from "node:crypto";
import { z } from "zod";
import { projectLocalWallTime } from "../routines/local-wall-time.js";

const timezone = "America/New_York";
const localDate = new Intl.DateTimeFormat("en-GB", {
  timeZone: timezone, calendar: "iso8601", numberingSystem: "latn",
  year: "numeric", month: "2-digit", day: "2-digit",
});
const ms = z.number().int().nonnegative().max(4_102_444_799_999);
const key = z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/);
const input = z.object({
  ownerId: key,
  nowMs: ms,
  optedIn: z.boolean(),
  maxLatenessMinutes: z.number().int().min(1).max(60),
  alreadyRecordedKeys: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(128),
  counts: z.object({
    calendarUpcoming: z.number().int().nonnegative().safe().nullable(),
    priorityOpen: z.number().int().nonnegative().safe().nullable(),
    pendingApprovals: z.number().int().nonnegative().safe().nullable(),
  }).strict(),
}).strict();

/** Deterministic in-app briefing preview: no model, network, scheduling or
 * delivery. The caller must select the active owner and verified counts.
 * Recording the dedupe key durably is required before enabling delivery. */
export function planDailyBriefing(value: unknown) {
  const checked = input.safeParse(value);
  if (!checked.success) return { status: "INVALID" as const };
  const { ownerId, nowMs, optedIn, maxLatenessMinutes, alreadyRecordedKeys, counts } = checked.data;
  if (!optedIn) return { status: "DISABLED" as const };
  const parts = Object.fromEntries(localDate.formatToParts(nowMs).map(({type,value})=>[type,value]));
  const date = [parts.year,parts.month,parts.day].join("-");
  if (!/^20\d\d-\d\d-\d\d$/.test(date)) return { status: "INVALID" as const };
  const chosen = projectLocalWallTime({
    timezone, intendedLocalTime: date + "T08:00", dstGapPolicy: "SKIP", dstFoldPolicy: "EARLIEST",
  });
  if (!chosen) return { status: "NOT_DUE" as const };
  const scheduledMs = Date.parse(chosen.scheduledFor);
  if (nowMs < scheduledMs || nowMs >= scheduledMs + maxLatenessMinutes * 60_000) {
    return { status: "NOT_DUE" as const };
  }
  const dedupeKey = createHash("sha256").update(JSON.stringify(["daily-briefing/v1",ownerId,timezone,date])).digest("hex");
  if (alreadyRecordedKeys.includes(dedupeKey)) return { status: "ALREADY_RECORDED" as const };
  return { status: "PREPARED" as const, date, timezone, scheduledFor: chosen.scheduledFor, dedupeKey, counts, modelCalls: 0 };
}
