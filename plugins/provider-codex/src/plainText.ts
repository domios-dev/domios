import { object } from "./runtimeProtocol";

/** Text from a tool or a model, safe to show: no control characters, and a visible mark when it is shortened. */
export function readable(value: unknown, limit = 1024): string {
  if (typeof value !== "string") return "";
  const clean = value.replace(/\r\n?/g,"\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,"").trim();
  if (clean.length <= limit) return clean;
  const cut = /[\uD800-\uDBFF]/.test(clean[limit - 1]) ? limit - 1 : limit;
  return `${clean.slice(0,cut)}… (${clean.length - cut} more characters)`;
}

export function oneLine(value: unknown, limit = 200): string {
  return readable(typeof value === "string" ? value.replace(/\s+/g," ") : value,limit);
}

/** Any JSON value as words: "a, b" for lists and "name: value" for objects, never brackets and quotes. */
export function plainValue(value: unknown, limit = 200): string {
  if (value === null || value === undefined) return "none";
  if (typeof value === "string") return oneLine(value,limit);
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (Array.isArray(value)) return oneLine(value.map(entry => plainValue(entry,limit)).join(", "),limit);
  if (typeof value === "object") return oneLine(Object.entries(object(value)).sort(([a],[b]) => a < b ? -1 : 1).map(([key,entry]) => `${key}: ${plainValue(entry,limit)}`).join(", "),limit);
  return String(value);
}
