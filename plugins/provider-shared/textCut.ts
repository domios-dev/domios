// A UTF-16 cut inside a surrogate pair leaves a lone surrogate, which the host's JSON
// decoder can only replace with U+FFFD; every bounded text a plugin emits cuts here.

const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

/** At most `units` leading UTF-16 units, one fewer when the cut would split a pair. */
export function headUnits(text: string, units: number): string {
  if (units >= text.length) return text;
  const end = Math.max(0, units);
  return end > 0 && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))
    ? text.slice(0, end - 1) : text.slice(0, end);
}

/** At most `units` trailing UTF-16 units, one fewer when the cut would split a pair. */
export function tailUnits(text: string, units: number): string {
  if (units >= text.length) return text;
  if (units <= 0) return "";
  const start = text.length - units;
  return isLow(text.charCodeAt(start)) && isHigh(text.charCodeAt(start - 1))
    ? text.slice(start + 1) : text.slice(start);
}

/** One-line tool summary: at most 120 code points, as the native session parsers count. */
export function cleanToolText(value: string, fallback: string): string {
  const text = String(value || "").replace(/[\r\n\t]+/g, " ").trim();
  if (!text) return fallback;
  const chars = [...text];
  return chars.length > 120 ? chars.slice(0, 117).join("") + "..." : text;
}
