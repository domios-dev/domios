import { t } from "@codeterm/chat-core";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

function formatUnit(count: number, unit: "s" | "m" | "h" | "d" | "mo" | "y"): string {
  switch (unit) {
    case "s": return t("{count}s", { count });
    case "m": return t("{count}m", { count });
    case "h": return t("{count}h", { count });
    case "d": return t("{count}d", { count });
    case "mo": return t("{count}mo", { count });
    case "y": return t("{count}y", { count });
  }
}

/** The largest whole unit of a span: "45s", "12m", "3h", "2d", "4mo", "1y". Only beside a label that says what it measures. */
export function formatSpan(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const span = Math.max(0, ms);
  if (span < MINUTE) return formatUnit(Math.floor(span / SECOND), "s");
  if (span < HOUR) return formatUnit(Math.floor(span / MINUTE), "m");
  if (span < DAY) return formatUnit(Math.floor(span / HOUR), "h");
  if (span < MONTH) return formatUnit(Math.floor(span / DAY), "d");
  if (span < YEAR) return formatUnit(Math.floor(span / MONTH), "mo");
  return formatUnit(Math.floor(span / YEAR), "y");
}

/** How long something ran: "45s", "3m 10s", "1h 5m", "2d 3h". */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const span = Math.max(0, ms);
  if (span < MINUTE) return formatUnit(Math.floor(span / SECOND), "s");
  const [major, minor, majorUnit, minorUnit]: [number, number, "m" | "h" | "d", "s" | "m" | "h"] = span < HOUR
    ? [Math.floor(span / MINUTE), Math.floor((span % MINUTE) / SECOND), "m", "s"]
    : span < DAY
      ? [Math.floor(span / HOUR), Math.floor((span % HOUR) / MINUTE), "h", "m"]
      : [Math.floor(span / DAY), Math.floor((span % DAY) / HOUR), "d", "h"];
  return minor > 0 || majorUnit === "m"
    ? `${formatUnit(major, majorUnit)} ${formatUnit(minor, minorUnit)}`
    : formatUnit(major, majorUnit);
}

/** How long ago: "just now", "12m ago", "2d ago". */
export function formatAge(ts: number, now: number): string {
  if (!Number.isFinite(ts) || !Number.isFinite(now)) return "";
  const age = now - ts;
  return age < MINUTE ? t("just now") : t("{span} ago", { span: formatSpan(age) });
}

/** Formats a relative duration spec such as "24h" or "1h30m" using locale unit labels. */
export function formatRelativeDurationSpec(spec: string): string | null {
  const trimmed = spec.trim();
  if (!trimmed || !/^(?:\d+[smhd]\s*)+$/i.test(trimmed)) return null;
  const parts: string[] = [];
  for (const match of trimmed.matchAll(/(\d+)([smhd])/gi)) {
    const count = Number(match[1]);
    const unit = match[2].toLowerCase() as "s" | "m" | "h" | "d";
    parts.push(formatUnit(count, unit));
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

/** How long until: "in <1m", "in 12m", "in 2d"; a moment already passed reads as an age. */
export function formatUntil(ts: number, now: number, approximate = false): string {
  if (!Number.isFinite(ts) || !Number.isFinite(now)) return "";
  const wait = ts - now;
  if (wait < 0) return formatAge(ts, now);
  if (wait < MINUTE) return t("in <1m");
  const span = formatSpan(wait);
  return approximate ? t("in ~{span}", { span }) : t("in {span}", { span });
}
