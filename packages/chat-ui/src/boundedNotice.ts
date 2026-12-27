import { msg, t } from "@codeterm/chat-core";

export const NOTICE_SUMMARY_MAX_CHARS = 160;
const OPAQUE_JSON_FALLBACK = msg("The model service reported an error.");

export interface BoundedNotice {
  summary: string;
  /** The full raw text, present only when the summary leaves part of it out. */
  details: string | null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readJsonMessage(value: unknown, depth = 0): string | null {
  if (depth > 6 || value == null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{")) {
      const nested = parseJsonObject(trimmed);
      if (nested) return readJsonMessage(nested, depth + 1);
    }
    return trimmed;
  }
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const nestedError = typeof obj.error === "object" && obj.error !== null && !Array.isArray(obj.error)
    ? obj.error
    : typeof obj.error === "string" && obj.error.trim().startsWith("{")
      ? parseJsonObject(obj.error.trim())
      : null;
  if (nestedError) {
    const found = readJsonMessage(nestedError, depth + 1);
    if (found) return found;
  }
  for (const key of ["message", "detail", "error_description", "reason"]) {
    const found = readJsonMessage(obj[key], depth + 1);
    if (found) return found;
  }
  return typeof obj.error === "string" ? readJsonMessage(obj.error, depth + 1) : null;
}

function extractJsonNotice(raw: string): string | null {
  const start = raw.startsWith("{") ? 0 : raw.endsWith("}") ? raw.indexOf("{") : -1;
  if (start < 0) return null;
  for (let at = start; at >= 0; at = raw.indexOf("{", at + 1)) {
    const parsed = parseJsonObject(raw.slice(at));
    if (!parsed) continue;
    const message = readJsonMessage(parsed);
    if (message) return message;
    if (at === 0) return t(OPAQUE_JSON_FALLBACK);
  }
  return null;
}

/** One bounded line for a status or error row: plain words only, with raw text kept for Copy details. */
export function boundedNotice(text: string): BoundedNotice {
  const raw = text.trim();
  const source = extractJsonNotice(raw) ?? raw;
  const line = source.split(/\r?\n/).map((part) => part.trim()).find((part) => /\p{L}/u.test(part)) ?? source;
  const sentence = line.match(/^.*?[.!?](?=\s|$)/u)?.[0] ?? line;
  const chars = Array.from(sentence);
  const summary = chars.length > NOTICE_SUMMARY_MAX_CHARS
    ? `${chars.slice(0, NOTICE_SUMMARY_MAX_CHARS - 1).join("").trimEnd()}…`
    : sentence;
  return { summary, details: summary === raw ? null : raw };
}
