import { getLocale } from "@codeterm/chat-core";

const UNITS = [
  { limit: 1_000_000_000, en: "B", ru: " млрд" },
  { limit: 1_000_000, en: "M", ru: " млн" },
  { limit: 1_000, en: "k", ru: " тыс." },
] as const;

/** 999, 1k, 1.1k, 9.9k, 10k, 999k, 1M, 1.2M (Russian: "1,2 млн", "184 тыс."): one decimal below ten units, none from ten up. */
export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const locale = getLocale();
  const isRu = locale === "ru";
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (Math.round(abs) < 1_000) return `${sign}${Math.round(abs)}`;
  for (let index = UNITS.length - 1; index >= 0; index -= 1) {
    const unit = UNITS[index];
    const larger = UNITS[index - 1];
    if (larger && abs >= larger.limit) continue;
    const scaled = abs / unit.limit;
    const digits = scaled >= 10 ? 0 : 1;
    const rawText = scaled.toFixed(digits).replace(/\.0$/, "");
    if (larger && Number(rawText) >= 1_000) return `${sign}${formatCompact(larger.limit).replace(/^-/, "")}`;
    const displayText = isRu ? rawText.replace(".", ",") : rawText;
    return `${sign}${displayText}${isRu ? unit.ru : unit.en}`;
  }
  return `${sign}${Math.round(abs)}`;
}

/** The exact value for a tooltip next to a compact count. */
export function formatExact(value: number): string {
  const locale = getLocale();
  return Math.round(value).toLocaleString(locale === "en" ? "en-US" : locale);
}
