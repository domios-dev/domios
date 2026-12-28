import { formatAge, formatRelativeDurationSpec, formatUntil } from "./timeLabels";
import { getLocale, t, tp, msg } from "../i18n";

/** Common cron schedule presets for UI selectors. */
export const SCHEDULE_PRESETS = [
  { label: msg("Every minute"), value: "* * * * *" },
  { label: msg("Every 5 min"), value: "*/5 * * * *" },
  { label: msg("Every hour"), value: "0 * * * *" },
  { label: msg("Every 6h"), value: "0 */6 * * *" },
  { label: msg("Daily 9 AM"), value: "0 9 * * *" },
  { label: msg("Weekly Mon 9 AM"), value: "0 9 * * 1" },
] as const;

const WEEKDAYS = [msg("Sun"), msg("Mon"), msg("Tue"), msg("Wed"), msg("Thu"), msg("Fri"), msg("Sat")];
// Dates sit inside English UI copy, so they must not follow the OS locale.
export const UI_LOCALE = "en";
const EPOCH_MS = /^\d{13}$/;

function wholeNumberInRange(value: string, min: number, max: number): boolean {
  if (!/^\d+$/.test(value)) return false;
  const n = parseInt(value, 10);
  return n >= min && n <= max;
}

function stepValue(value: string, max: number): number | null {
  if (!value.startsWith("*/")) return null;
  const raw = value.slice(2);
  if (!/^\d+$/.test(raw)) return null;
  const n = parseInt(raw, 10);
  return n >= 1 && n <= max ? n : null;
}

/** Describe a cron schedule string in human-readable form. */
export function describeSchedule(cron: string): string {
  const trimmed = cron.trim();
  if (EPOCH_MS.test(trimmed)) return t("at {time}", { time: formatTime(Number(trimmed)) });
  const relative = /^in\s+(.+)$/i.exec(trimmed);
  if (relative) {
    const span = formatRelativeDurationSpec(relative[1]);
    if (span) return t("in {span}", { span });
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return cron;
  const [min, hour, dom, mon, dow] = parts;

  if (min === "*" && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return t("Every minute");
  }

  if (dom === "*" && mon === "*" && dow === "*") {
    const minStep = stepValue(min, 59);
    if (minStep !== null && hour === "*") {
      return tp("Every {count} minute", "Every {count} minutes", minStep, { count: minStep });
    }
    if (min === "0" && hour === "*") return t("Every hour");

    const hourStep = stepValue(hour, 23);
    if (hourStep !== null && wholeNumberInRange(min, 0, 59)) {
      return tp(
        "Every {count} hour at :{min}",
        "Every {count} hours at :{min}",
        hourStep,
        { count: hourStep, min: min.padStart(2, "0") },
      );
    }
    if (wholeNumberInRange(hour, 0, 23) && wholeNumberInRange(min, 0, 59)) {
      return t("Daily at {hour}:{min}", { hour, min: min.padStart(2, "0") });
    }
    return cron;
  }

  if (dom === "*" && mon === "*" && dow !== "*") {
    if (wholeNumberInRange(dow, 0, 6) && wholeNumberInRange(hour, 0, 23) && wholeNumberInRange(min, 0, 59)) {
      return t("Every {weekday} at {hour}:{min}", {
        weekday: t(WEEKDAYS[parseInt(dow, 10)]),
        hour,
        min: min.padStart(2, "0"),
      });
    }
    return cron;
  }

  return cron;
}

function zoneCalendar(at: number, timeZone: string): number[] {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(at);
  return ["year", "month", "day", "hour", "minute"].map(type => Number(parts.find(part => part.type === type)?.value));
}

function calendarStamp([year, month, day, hour, minute]: number[]): number {
  return Date.UTC(year, month - 1, day, hour, minute);
}

function nominalInstant(calendar: number[], zone: string): number | null {
  const nominal = calendarStamp(calendar);
  let instant = nominal;
  for (let attempt = 0; attempt < 4; attempt++) {
    const correction = nominal - calendarStamp(zoneCalendar(instant, zone));
    if (correction === 0) return instant;
    instant += correction;
  }
  return null;
}

export function describeLocalSchedule(cron: string, sourceZone: string | null | undefined, now: number, viewerZone: string): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return describeSchedule(cron);
  const [minute, hour, day, month, weekday] = parts;
  if (hour === "*" || hour.startsWith("*/")) return describeSchedule(cron);
  if (sourceZone === "") sourceZone = "UTC";
  if (!sourceZone || !wholeNumberInRange(minute, 0, 59) || !wholeNumberInRange(hour, 0, 23) || day !== "*" || month !== "*") return cron;
  const days = weekday === "*" ? [] : weekday.split(",").flatMap(value => {
    const range = /^([0-7])-([0-7])$/.exec(value);
    return range && Number(range[1]) <= Number(range[2])
      ? Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, index) => String(Number(range[1]) + index)) : [value];
  });
  if (days.some(value => !wholeNumberInRange(value, 0, 7))) return cron;
  try {
    const [year, sourceMonth, sourceDay] = zoneCalendar(now, sourceZone);
    const today = Date.UTC(year, sourceMonth - 1, sourceDay);
    const sourceWeekday = new Date(today).getUTCDay();
    const requestedDays = days.length ? [...new Set(days.map(value => Number(value) % 7))] : [sourceWeekday];
    const groups = new Map<string, { hour: string; min: string; weekdays: string[] }>();
    for (const requested of requestedDays) {
      let date = new Date(today + ((requested - sourceWeekday + 7) % 7) * 86_400_000);
      let instant = nominalInstant([date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), Number(hour), Number(minute)], sourceZone);
      if (instant !== null && instant <= now) {
        date = new Date(date.getTime() + (days.length ? 7 : 1) * 86_400_000);
        instant = nominalInstant([date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), Number(hour), Number(minute)], sourceZone);
      }
      if (instant === null) return cron;
      const local = zoneCalendar(instant, viewerZone);
      const localHour = String(local[3]);
      const localMinute = String(local[4]).padStart(2, "0");
      if (!days.length) return t("Daily at {hour}:{min}", { hour: localHour, min: localMinute });
      const key = `${localHour}:${localMinute}`;
      const group = groups.get(key) ?? { hour: localHour, min: localMinute, weekdays: [] };
      group.weekdays.push(new Intl.DateTimeFormat(getLocale(), { timeZone: viewerZone, weekday: "short" }).format(instant));
      groups.set(key, group);
    }
    return [...groups.values()].map(group => t("Every {weekday} at {hour}:{min}", {
      weekday: new Intl.ListFormat(getLocale(), { type: "conjunction", style: "short" }).format(group.weekdays), hour: group.hour, min: group.min,
    })).join(" · ");
  } catch {
    return cron;
  }
}

export function timeAgo(ts: number): string {
  return formatAge(ts, Date.now());
}

/** Format a timestamp for display — "Apr 2, 10:30 AM". */
export function formatTime(ms: number): string {
  const locale = getLocale();
  return new Date(ms).toLocaleString(locale === "en" ? UI_LOCALE : locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Relative future time — "in 5m", "in 2h", "tomorrow 14:30", or absolute date. */
export function formatFuture(ms: number, includeTimestamp = false): string {
  const now = Date.now();
  const diff = ms - now;
  if (diff >= 2 * 86_400_000) return formatTime(ms);
  const locale = getLocale();
  let relative: string;
  if (diff < 0) relative = t("overdue");
  else if (diff < 86_400_000) relative = formatUntil(ms, now);
  else relative = t("tomorrow {time}", { time: new Date(ms).toLocaleTimeString(locale === "en" ? UI_LOCALE : locale, { hour: "2-digit", minute: "2-digit" }) });
  return includeTimestamp ? `${relative} · ${formatTime(ms)}` : relative;
}
