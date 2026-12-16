// Generated from expo-hermes; edit the private source, not this mirror.
/** Signed lifecycle events (#44). */
// ADR-0010: signed lifecycle events — scope, category mapping, templates and data allowlist

import { createHmac, timingSafeEqual } from "node:crypto";

export type EventType =
  | "run.completed"
  | "run.error"
  | "approval.request"
  | "write.staged"
  | "bot.completed";
export type EventCategory = "turn_complete" | "approval_needed" | "error";

/** Maps the adapter's event type to the server-chosen push category. */
// ADR-0010: category is server-authoritative; unknown event types are rejected, not defaulted.
const EVENT_CATEGORY: Record<EventType, EventCategory> = {
  "run.completed": "turn_complete",
  "run.error": "error",
  "approval.request": "approval_needed",
  "write.staged": "approval_needed",
  "bot.completed": "turn_complete",
};

/** Generic, content-free notification templates per category. */
// ADR-0010: payloads carry no message content; the relay alone names what a category means.
const TEMPLATES: Record<EventCategory, { title: string; body: string }> = {
  turn_complete: { title: "Hermes", body: "Agent turn finished." },
  approval_needed: { title: "Hermes", body: "Your approval is needed." },
  error: { title: "Hermes", body: "Something went wrong." },
};

const BOT_COMPLETED_TEMPLATE = { title: "Hermes", body: "A Bot finished a turn." };

export function categoryFor(eventType: string): EventCategory | null {
  return (EVENT_CATEGORY as Record<string, EventCategory | undefined>)[eventType] ?? null;
}

export function templateFor(
  category: EventCategory,
  eventType?: string
): { title: string; body: string } {
  if (eventType === "bot.completed") return BOT_COMPLETED_TEMPLATE;
  return TEMPLATES[category];
}

/** Structural routing keys permitted in the adapter-supplied `data` field. */
// ADR-0010: only string/number routing keys survive; client-supplied category/event_type are dropped.
const ALLOWED_DATA_KEYS = new Set(["screen", "tab", "run_id", "subsystem", "dest", "event_id"]);

export function sanitizeEventData(data: unknown): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  if (!data || typeof data !== "object") return out;
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (ALLOWED_DATA_KEYS.has(key) && (typeof value === "string" || typeof value === "number")) {
      out[key] = value;
    }
  }
  return out;
}

/** Absolute-clock freshness window for a signed event. */
// ADR-0010: absolute `ts`, not a relative timeout, so a stale signed event cannot be replayed.
export const EVENT_MAX_SKEW_MS = 5 * 60 * 1000;

export function isFreshTimestamp(ts: unknown, now: number): boolean {
  return typeof ts === "number" && Number.isFinite(ts) && Math.abs(now - ts) <= EVENT_MAX_SKEW_MS;
}

/** Verify an `X-Hub-Signature-256` HMAC against every api_key on file. */
// ADR-0010: any profile key may sign; api_keys does not distinguish gateway from device keys.
export function verifyEventSignature(
  apiKeys: string[],
  rawBody: string,
  signatureHeader: string | null
): boolean {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const providedBuf = Buffer.from(signatureHeader.slice("sha256=".length), "hex");
  for (const key of apiKeys) {
    const expectedBuf = createHmac("sha256", key).update(rawBody).digest();
    if (expectedBuf.length === providedBuf.length && timingSafeEqual(expectedBuf, providedBuf)) {
      return true;
    }
  }
  return false;
}

/** Fixed-window per-profile event rate limit. */
// ADR-0010: redis INCR/EXPIRE, no new table; deliberately below a plausible event storm.
export const EVENTS_RATE_LIMIT_PER_MINUTE = 10;
export const EVENTS_RATE_LIMIT_WINDOW_S = 60;

/** Categories the chat-message push may claim (#50). */
const CHAT_CATEGORIES = new Set<string>(["turn_complete"]);

export function chatCategoryFor(value: unknown): EventCategory | null {
  return typeof value === "string" && CHAT_CATEGORIES.has(value) ? (value as EventCategory) : null;
}
