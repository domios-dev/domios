import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { getLocale, timestampMs } from "@codeterm/chat-core";

export type MessageTimeSide = "left" | "right";

// Constructing an Intl.DateTimeFormat costs far more than formatting; a long transcript formats every row.
const MAX_TIME_LOCALES = 16;
const MAX_CACHED_TIMES_PER_LOCALE = 2048;
const shortTimeFormats = new Map<string, Intl.DateTimeFormat>();
const shortTimeCache = new Map<string, Map<number, string>>();
let fullTimeFormatLocale: string | null = null;
let fullTimeFormat: Intl.DateTimeFormat | null = null;

export function formatMessageTime(timestamp: number, locale?: string): string {
  const resolvedLocale = locale ?? getLocale();
  const key = resolvedLocale;
  let format = shortTimeFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(resolvedLocale, { hour: "numeric", minute: "2-digit" });
    shortTimeFormats.set(key, format);
  }
  if (!Number.isFinite(timestamp)) return format.format(timestamp);
  const stamp = Math.trunc(timestamp);
  let localeCache = shortTimeCache.get(key);
  const cached = localeCache?.get(stamp);
  if (cached !== undefined) return cached;
  const formatted = format.format(stamp);
  if (!localeCache) {
    if (shortTimeCache.size >= MAX_TIME_LOCALES) {
      const oldestLocale = shortTimeCache.keys().next().value;
      if (oldestLocale !== undefined) shortTimeCache.delete(oldestLocale);
    }
    localeCache = new Map<number, string>();
    shortTimeCache.set(key, localeCache);
  }
  if (localeCache.size >= MAX_CACHED_TIMES_PER_LOCALE) {
    const oldestStamp = localeCache.keys().next().value;
    if (oldestStamp !== undefined) localeCache.delete(oldestStamp);
  }
  localeCache.set(stamp, formatted);
  return formatted;
}

function formatFullMessageTime(date: Date): string {
  const locale = getLocale();
  if (!fullTimeFormat || fullTimeFormatLocale !== locale) {
    fullTimeFormatLocale = locale;
    fullTimeFormat = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "short" });
  }
  return fullTimeFormat.format(date);
}

export function MessageTime({ timestamp, side }: { timestamp?: NormalizedChatMessage["timestamp"]; side: MessageTimeSide }) {
  const timeMs = timestampMs(timestamp);
  if (timeMs == null) return null;

  const date = new Date(timeMs);
  if (!Number.isFinite(date.getTime())) return null;

  return (
    <time
      className={`ct-chat-message-time ct-chat-message-time--${side}`}
      data-testid="chat-message-time"
      dateTime={date.toISOString()}
      title={formatFullMessageTime(date)}
      aria-label={formatFullMessageTime(date)}
    >
      {formatMessageTime(timeMs)}
    </time>
  );
}
