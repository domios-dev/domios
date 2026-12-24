import { getLocale, t } from "@codeterm/chat-core";

export function relativeTime(value: string | number | undefined, now: number = Date.now()): string | null {
  if (value == null) return null;
  const ms = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(ms)) return null;
  const deltaSec = Math.round((ms - now) / 1000);
  const past = deltaSec <= 0;
  const abs = Math.abs(deltaSec);
  if (abs < 45) return t("just now");
  let span: string;
  if (abs < 3600) {
    span = t("{count}m", { count: Math.round(abs / 60) });
  } else if (abs < 86400) {
    span = t("{count}h", { count: Math.round(abs / 3600) });
  } else {
    span = t("{count}d", { count: Math.round(abs / 86400) });
  }
  return past ? t("{span} ago", { span }) : t("in {span}", { span });
}

// Absolute local timestamp for the hover/title affordance.
export function absoluteTime(value: string | number | undefined): string | null {
  if (value == null) return null;
  const ms = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleString(getLocale());
}

// time for display plus a full absolute label for the title attribute.
export function messageTimestamp(value: string | undefined): { short: string; full: string } | null {
  if (!value) return null;
  const date = new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return null;
  const locale = getLocale();
  return {
    short: date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }),
    full: date.toLocaleString(locale),
  };
}
