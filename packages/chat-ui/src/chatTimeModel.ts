const CHAT_COLUMN_INSET = 20;
const CHAT_TIME_GAP = 8;

export function showChatTimeGutter(paneWidth: number, timestampWidth: number, columnWidth: number): boolean {
  if (![paneWidth, timestampWidth, columnWidth].every(Number.isFinite) || paneWidth < 0 || timestampWidth < 0 || columnWidth < 0) return false;
  const rowWidth = Math.min(columnWidth, Math.max(0, paneWidth - CHAT_COLUMN_INSET * 2));
  const sideMargin = (paneWidth - rowWidth) / 2;
  return sideMargin >= timestampWidth + CHAT_TIME_GAP + CHAT_COLUMN_INSET;
}

export function chatHorizontalInsets(width: number, _composerInset: number, timestampWidth: number, columnWidth: number) {
  if (Number.isFinite(width) && width > 0 && width <= 480 && Number.isFinite(timestampWidth)) {
    const timeWidth = Math.max(28, Math.ceil(timestampWidth));
    return { composerInset: 12, contentInset: 16 + timeWidth, timeGutter: timeWidth + CHAT_TIME_GAP };
  }
  const timeGutter = showChatTimeGutter(width, timestampWidth, columnWidth) ? timestampWidth + CHAT_TIME_GAP : 0;
  return { composerInset: 20, contentInset: 20, timeGutter };
}

export interface ChatTimeLabels { today: string; yesterday: string }
export interface ChatTimeContext {
  now: number;
  timeZone: string;
  locale?: string;
  labels: ChatTimeLabels;
}

const MAX_VALID_DATE_MS = 8.64e15;
const MAX_CACHED_ZONES = 16;
const MAX_CACHED_DAYS_PER_ZONE = 4096;
const MAX_CACHED_LONG_DATES = 512;

const formats = new Map<string, Intl.DateTimeFormat>();
const localDayFormats = new Map<string, Intl.DateTimeFormat>();
const longDateFormats = new Map<string, Intl.DateTimeFormat>();
const localDayCache = new Map<string, Map<number, number>>();
const longDateLabelCache = new Map<string, string>();

function formatter(locale: string | undefined, timeZone: string, options: Intl.DateTimeFormatOptions) {
  const key = JSON.stringify([locale, timeZone, options]);
  let format = formats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, { ...options, timeZone });
    formats.set(key, format);
  }
  return format;
}

function localDayFormatter(timeZone: string): Intl.DateTimeFormat {
  let format = localDayFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "numeric", day: "numeric", timeZone });
    localDayFormats.set(timeZone, format);
  }
  return format;
}

function longDateLabel(timestamp: number, day: number, locale: string | undefined, timeZone: string): string {
  const labelKey = `${locale ?? ""}\0${timeZone}\0${day}`;
  const cached = longDateLabelCache.get(labelKey);
  if (cached !== undefined) return cached;
  const formatKey = `${locale ?? ""}\0${timeZone}`;
  let format = longDateFormats.get(formatKey);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone });
    longDateFormats.set(formatKey, format);
  }
  const label = format.format(timestamp);
  if (longDateLabelCache.size >= MAX_CACHED_LONG_DATES) {
    const oldest = longDateLabelCache.keys().next().value;
    if (oldest !== undefined) longDateLabelCache.delete(oldest);
  }
  longDateLabelCache.set(labelKey, label);
  return label;
}

export function chatLocalDay(timestamp: number, timeZone: string): number | null {
  if (!Number.isFinite(timestamp) || Math.abs(timestamp) > MAX_VALID_DATE_MS) return null;
  const key = Math.trunc(timestamp);
  let zoneCache = localDayCache.get(timeZone);
  const cached = zoneCache?.get(key);
  if (cached !== undefined) return cached;
  const parts = localDayFormatter(timeZone).formatToParts(key);
  let year = Number.NaN;
  let month = Number.NaN;
  let day = Number.NaN;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
  }
  const utcDay = Date.UTC(year, month - 1, day);
  if (!zoneCache) {
    if (localDayCache.size >= MAX_CACHED_ZONES) {
      const oldestZone = localDayCache.keys().next().value;
      if (oldestZone !== undefined) localDayCache.delete(oldestZone);
    }
    zoneCache = new Map<number, number>();
    localDayCache.set(timeZone, zoneCache);
  }
  if (zoneCache.size >= MAX_CACHED_DAYS_PER_ZONE) {
    const oldestKey = zoneCache.keys().next().value;
    if (oldestKey !== undefined) zoneCache.delete(oldestKey);
  }
  zoneCache.set(key, utcDay);
  return utcDay;
}

export function messageTimeLabels(timestamp: number, context: Pick<ChatTimeContext, "timeZone" | "locale"> & { now?: number }) {
  if (!Number.isFinite(new Date(timestamp).getTime())) return null;
  const year = (value: number) => formatter(context.locale, context.timeZone, { year: "numeric" }).format(value);
  const sameYear = context.now != null && year(context.now) === year(timestamp);
  return {
    time: formatter(context.locale, context.timeZone, { hour: "numeric", minute: "2-digit" }).format(timestamp),
    date: formatter(context.locale, context.timeZone, { dateStyle: "full" }).format(timestamp),
    shortDate: formatter(context.locale, context.timeZone, sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" }).format(timestamp),
    dateTime: new Date(timestamp).toISOString(),
  };
}

/** After a message whose day is unknown, the first dated row opens no day: the earlier messages may share it. */
export function chatDaySeparators(timestamps: readonly (number | null)[], context: ChatTimeContext,
  undatedMessage: (index: number) => boolean = () => false, transcriptPartial = false): ReadonlyMap<number, string> {
  const result = new Map<number, string>();
  const today = chatLocalDay(context.now, context.timeZone);
  let previous: number | null = null;
  // Rows known to be missing above these may be undated, so the first dated row cannot claim to open a day.
  let unknownBefore = transcriptPartial;
  for (let index = 0; index < timestamps.length; index++) {
    const timestamp = timestamps[index];
    const day = timestamp == null ? null : chatLocalDay(timestamp, context.timeZone);
    if (timestamp == null || day == null) {
      unknownBefore ||= undatedMessage(index);
      continue;
    }
    if (day !== previous && !(previous == null && unknownBefore)) {
      result.set(index, day === today ? context.labels.today
        : today != null && day === today - 86_400_000 ? context.labels.yesterday
        : longDateLabel(timestamp, day, context.locale, context.timeZone));
    }
    previous = day;
  }
  return result;
}
