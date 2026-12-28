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

export function describeLocalSchedule(cron: string, nextRun: number | null | undefined, timeZone?: string): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return describeSchedule(cron);
  if (!nextRun || !Number.isFinite(nextRun)) return cron;
  const [minute, hour, day, month, weekday] = parts;
  if (!wholeNumberInRange(minute, 0, 59) || !wholeNumberInRange(hour, 0, 23) || day !== "*" || month !== "*") return describeSchedule(cron);
  const date = new Date(nextRun);
  const clock = new Intl.DateTimeFormat(getLocale(), { timeZone, hour: "numeric", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const localHour = clock.find(part => part.type === "hour")?.value ?? hour;
  const localMinute = clock.find(part => part.type === "minute")?.value ?? minute;
  if (weekday === "*") return t("Daily at {hour}:{min}", { hour: String(Number(localHour)), min: localMinute });
  if (wholeNumberInRange(weekday, 0, 7)) return t("Every {weekday} at {hour}:{min}", {
    weekday: new Intl.DateTimeFormat(getLocale(), { timeZone, weekday: "short" }).format(date),
    hour: String(Number(localHour)), min: localMinute,
  });
  return describeSchedule(cron);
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
