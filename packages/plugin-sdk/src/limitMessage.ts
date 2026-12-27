export interface RuntimeLimitMessage {prefix:string; suffix:string; reset:"duration"|"time"; alternatePrefixes?:readonly string[]; resetPrefix?:string}

export function validLimitMessage(value:unknown): value is RuntimeLimitMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry=value as Record<string,unknown>;
  const keys=Object.keys(entry);
  const validPrefix=(prefix:unknown):prefix is string=>typeof prefix === "string" && [...prefix].length > 0 && [...prefix].length <= 512 && !/[\u0000-\u001f\u007f-\u009f]/.test(prefix);
  return keys.every(key=>["prefix","suffix","reset","alternatePrefixes","resetPrefix"].includes(key))
    && typeof entry.prefix === "string" && [...entry.prefix].length > 0 && [...entry.prefix].length <= 512
    && typeof entry.suffix === "string" && [...entry.suffix].length <= 512
    && !/[\u0000-\u001f\u007f-\u009f]/.test(entry.prefix+entry.suffix)
    && (entry.reset === "duration" || entry.reset === "time")
    && (entry.resetPrefix === undefined || validPrefix(entry.resetPrefix))
    && (entry.alternatePrefixes === undefined || Array.isArray(entry.alternatePrefixes)
      && entry.alternatePrefixes.length <= 4 && entry.alternatePrefixes.every(validPrefix)
      && (entry.alternatePrefixes.length === 0 || validPrefix(entry.resetPrefix)));
}
