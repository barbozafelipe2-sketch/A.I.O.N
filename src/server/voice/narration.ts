import {createHash} from "node:crypto";
import {readChatSegments} from "../chat/segments.js";
import {accountMessageAfterResetSql} from "../chat/account-chat-reset.js";

const maxCharacters = 6_000;
export const maxNarrationParts = 10;
const maxNarrationCharacters = 48_000;

/** Split only at Unicode code point boundaries; preserve all normalized text. */
export function narrationParts(text: string): string[] {
  const points = Array.from(text);
  if (!points.length || points.length > maxNarrationCharacters) return [];
  const parts: string[] = [];
  let offset = 0;
  while (offset < points.length) {
    let end = Math.min(offset + maxCharacters, points.length);
    if (end < points.length) {
      for (let i = end; i > offset + 4_800; i--) {
        if (points[i - 1] === " ") {end = i; break;}
      }
    }
    parts.push(points.slice(offset, end).join(""));
    offset = end;
  }
  return parts.length <= maxNarrationParts ? parts : [];
}
const maxAudioBytes = 2_400_000;
const claimWindow = 60_000;
const model = "eleven_flash_v2_5";
const outputFormat = "mp3_22050_32";
type Environment=Readonly<Record<string,string|undefined>>;
export function narrationVoiceIssue(voice:string|undefined):"NARRATION_VOICE_MISSING"|"NARRATION_VOICE_INVALID"|null{
  return !voice?"NARRATION_VOICE_MISSING":!/^[A-Za-z0-9]{20}$/.test(voice)?"NARRATION_VOICE_INVALID":null;
}
export function narrationConfigIssue(env:Environment=process.env){
  const voiceIssue=narrationVoiceIssue(env.ELEVENLABS_VOICE_ID?.trim());
  const key=env.ELEVENLABS_API_KEY?.trim();
  return voiceIssue??(!key||/[\r\n]/.test(key)?"NARRATION_KEY_MISSING":null);
}

export type NarrationScope = {
  userId: string; projectId: string | null; messageId: string; version: number; part?: number;
};
type Db = {query<T>(sql: string, args: unknown[]): Promise<{rows: T[]}>};
type Message = {version: number; content_ref: string | null; content_text: string | null; generation_id: string | null};
export type NarrationText =
  | {kind: "TEXT"; text: string; part?: number; parts?: number}
  | {kind: "NOT_FOUND" | "NARRATION_TOO_LONG" | "NARRATION_TEXT_UNAVAILABLE" | "NARRATION_PART_NOT_FOUND"};

export async function loadNarrationText(db: Db, input: NarrationScope): Promise<NarrationText> {
  const {rows: [row]} = await db.query<Message>(`
    SELECT m.version, m.content_ref, m.content_text, m.generation_id
    FROM messages m
    JOIN conversations c ON c.id=m.conversation_id AND c.user_id=m.user_id AND c.kind='MAIN'
    JOIN users u ON u.id=m.user_id AND u.status='ACTIVE'
    WHERE m.user_id=$1 AND m.id=$2 AND m.project_id IS NOT DISTINCT FROM $3::uuid AND m.version=$4
      AND m.role='ASSISTANT' AND m.status='COMPLETE'
      AND ${accountMessageAfterResetSql()}
      AND NOT EXISTS (SELECT 1 FROM messages newer WHERE newer.user_id=m.user_id AND newer.conversation_id=m.conversation_id
        AND newer.project_id IS NOT DISTINCT FROM m.project_id
        AND newer.revision_of_id IN (m.id,m.reply_to_id))
      AND (m.project_id IS NULL OR EXISTS (
        SELECT 1 FROM projects p WHERE p.id=m.project_id AND p.user_id=m.user_id AND p.status='ACTIVE'
      ))
  `, [input.userId, input.messageId, input.projectId, input.version]);
  if (!row) return {kind: "NOT_FOUND"};
  if (row.content_ref !== null) return {kind: "NARRATION_TEXT_UNAVAILABLE"};
  let text = row.content_text ?? "";
  if (row.generation_id) {
    text = "";
    let after = 0;
    for (let pages = 0; ; pages++) {
      const page = await readChatSegments(db, {...input, generationId: row.generation_id, after, limit: 64});
      if (page.kind !== "PAGE" || page.status !== "COMPLETE") return {kind: "NARRATION_TEXT_UNAVAILABLE"};
      text += page.segments.map(s => s.text).join("");
      if (text.length > maxNarrationCharacters * 4) return {kind: "NARRATION_TOO_LONG"};
      if (!page.hasMore) break;
      if (input.part === undefined || pages >= 3 || page.after <= after) return {kind: "NARRATION_TOO_LONG"};
      after = page.after;
    }
  }
  if (text.length > (input.part === undefined ? maxCharacters : maxNarrationCharacters) * 4) return {kind: "NARRATION_TOO_LONG"};
  text = text.replace(/A\.I\.O\.N\.?|\bAION\b/g, "hey-on").replace(/\s+/g, " ").trim();
  if (!text || text.includes("\0")) return {kind: "NARRATION_TEXT_UNAVAILABLE"};
  if (input.part === undefined) {
    if (Array.from(text).length > maxCharacters) return {kind: "NARRATION_TOO_LONG"};
    return {kind: "TEXT", text};
  }
  const parts = narrationParts(text);
  if (!parts.length) return {kind: "NARRATION_TOO_LONG"};
  const selected = parts[input.part - 1];
  if (!selected) return {kind: "NARRATION_PART_NOT_FOUND"};
  return {kind: "TEXT", text: selected, part: input.part, parts: parts.length};
}

type Cache = {
  read(key: string): Promise<ArrayBuffer | null>;
  save(key: string, payload: ArrayBuffer): Promise<void>;
  claim(key: string, now: number): Promise<boolean>;
  claimTime(key: string): Promise<number | null>;
  release(key: string): Promise<void>;
};
type Synthesis =
  | {kind: "AUDIO"; bytes: ArrayBuffer}
  | {kind: "NARRATION_REJECTED"; reason?:"NARRATION_PROVIDER_AUTH"|"NARRATION_PROVIDER_VOICE"}
  | {kind: "NARRATION_UNCERTAIN"};
type Result = Synthesis | {kind: "NARRATION_PENDING" | "NARRATION_UNAVAILABLE" | "NARRATION_STORAGE_UNAVAILABLE" | "NARRATION_CANCELLED"};

export async function synthesizeNarration(request: typeof fetch, apiKey: string, voice: string, text: string): Promise<Synthesis> {
  try {
    const response = await request(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=${outputFormat}`, {
      method: "POST",
      headers: {"xi-api-key": apiKey, "content-type": "application/json", "accept": "audio/mpeg"},
      body: JSON.stringify({text, model_id: model}),
      signal: AbortSignal.timeout(24_000),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if(response.status===401||response.status===403)return {kind:"NARRATION_REJECTED",reason:"NARRATION_PROVIDER_AUTH"};
      if(response.status===404)return {kind:"NARRATION_REJECTED",reason:"NARRATION_PROVIDER_VOICE"};
      return [400,422,429].includes(response.status)?{kind:"NARRATION_REJECTED"}:{kind:"NARRATION_UNCERTAIN"};
    }
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "audio/mpeg" || !response.body) {
      await response.body?.cancel().catch(() => {});
      return {kind: "NARRATION_UNCERTAIN"};
    }
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > maxAudioBytes) {
          await reader.cancel().catch(() => {});
          return {kind: "NARRATION_UNCERTAIN"};
        }
        parts.push(part.value);
      }
    } finally {reader.releaseLock();}
    if (total === 0) return {kind: "NARRATION_UNCERTAIN"};
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {bytes.set(part, offset); offset += part.byteLength;}
    return {kind: "AUDIO", bytes: bytes.buffer};
  } catch {return {kind: "NARRATION_UNCERTAIN"};}
}

export async function generateNarration(input: NarrationScope & {text: string; voice: string}, deps: {
  cache: Cache; synthesize?: () => Promise<Synthesis>; now?: () => number; canSynthesize?:()=>boolean;
}): Promise<Result> {
  const {cache, synthesize, now = Date.now} = deps;
  const key = createHash("sha256").update(JSON.stringify([
    "aion-narration-v1", input.userId, input.projectId, input.messageId, input.version,
    input.voice, model, outputFormat, input.text,
  ])).digest("hex");
  const read = async () => {
    const bytes = await cache.read(key);
    if (bytes && (bytes.byteLength === 0 || bytes.byteLength > maxAudioBytes)) throw new Error("Invalid narration object");
    return bytes;
  };
  try {
    const hit = await read();
    if (hit) return {kind: "AUDIO", bytes: hit};
    if (!synthesize) return {kind: "NARRATION_UNAVAILABLE"};
    if (!await cache.claim(key, now())) {
      const saved = await read();
      if (saved) return {kind: "AUDIO", bytes: saved};
      const claimedAt = await cache.claimTime(key);
      return {kind: claimedAt === null || now() - claimedAt < claimWindow ? "NARRATION_PENDING" : "NARRATION_UNCERTAIN"};
    }
    // Cancellation before the provider request is safe to release; once the
    // request starts, its claim is retained until proved rejected or cached.
    if(deps.canSynthesize?.()===false){await cache.release(key);return {kind:"NARRATION_CANCELLED"};}
    // A paid call with an uncertain outcome is never repeated automatically.
    try {
      const result = await synthesize();
      if (result.kind === "NARRATION_REJECTED") await cache.release(key);
      if (result.kind !== "AUDIO") return result;
      await cache.save(key, result.bytes);
      return result;
    } catch {return {kind: "NARRATION_UNCERTAIN"};}
  } catch {return {kind: "NARRATION_STORAGE_UNAVAILABLE"};}
}
