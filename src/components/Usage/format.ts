import { formatAge } from "../../lib/timeLabels";
import { getLocale, t } from "../../i18n";

export function formatRelative(now: number, then: number): string {
  return formatAge(then, now);
}

export function formatResetsAt(ms: number, now: number): string {
  const d = new Date(ms);
  const locale = getLocale() === "ru" ? "ru-RU" : "en-US";
  const sameDay = new Date(now).toDateString() === d.toDateString();
  const time = d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  if (sameDay) {
    const remain = Math.max(0, ms - now);
    const h = Math.floor(remain / 3_600_000);
    const m = Math.floor((remain % 3_600_000) / 60_000);
    return h > 0
      ? t("resets {time} · in {h}h {m}m", { time, h, m })
      : t("resets {time} · in {m}m", { time, m });
  }
  const date = d.toLocaleDateString(locale, { month: "short", day: "numeric" });
  return t("resets {date} · {time}", { date, time });
}

export function formatSpend(cents: number): string {
  const dollars = cents / 100;
  return dollars >= 100 ? `$${Math.round(dollars)}` : `$${dollars.toFixed(2)}`;
}

export function formatStampShort(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleString(getLocale() === "ru" ? "ru-RU" : undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
