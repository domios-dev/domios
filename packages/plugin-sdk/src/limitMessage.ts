export interface RuntimeLimitMessage {prefix:string; suffix:string; reset:"duration"|"time"}

export function validLimitMessage(value:unknown): value is RuntimeLimitMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry=value as Record<string,unknown>;
  const keys=Object.keys(entry);
  return keys.length === 3 && keys.every(key=>["prefix","suffix","reset"].includes(key))
    && typeof entry.prefix === "string" && [...entry.prefix].length > 0 && [...entry.prefix].length <= 512
    && typeof entry.suffix === "string" && [...entry.suffix].length <= 512
    && !/[\u0000-\u001f\u007f-\u009f]/.test(entry.prefix+entry.suffix)
    && (entry.reset === "duration" || entry.reset === "time");
}
