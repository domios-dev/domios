export const EMBED_MIN_HEIGHT_PX = 80;
export const EMBED_MAX_HEIGHT_PX = 640;
export const EMBED_DEFAULT_HEIGHT_PX = 260;
export const EMBED_MIN_THROTTLE_MS = 500;
export const EMBED_MAX_THROTTLE_MS = 5000;
export const EMBED_DEFAULT_THROTTLE_MS = 500;
export const EMBED_MAX_THUMBNAIL_DATA_URI_BYTES = 64 * 1024;

export interface AppEmbedHeightSpec {
  min?: number | null;
  max?: number | null;
  default?: number | null;
}

export interface AppEmbedSpec {
  id: string;
  title: string;
  description?: string | null;
  route: string;
  params?: Record<string, unknown> | null;
  height?: AppEmbedHeightSpec | null;
  live?: boolean;
  throttle_ms?: number | null;
  open_object?: string | null;
}

export interface AppEmbedHeightBounds {
  min: number;
  max: number;
  defaultHeight: number;
}

export interface AppEmbedSnapshot {
  status?: string;
  progress?: number | null;
  summary?: string;
  thumbnailUrl?: string;
  updatedAt: number;
}

export interface EmbedParamValidationResult {
  ok: boolean;
  errors: string[];
}

export function clampEmbedHeight(value: number, min: number, max: number): number {
  const rounded = Math.round(Number.isFinite(value) ? value : EMBED_DEFAULT_HEIGHT_PX);
  return Math.max(min, Math.min(max, rounded));
}

export function resolveEmbedHeightBounds(spec?: AppEmbedHeightSpec | null): AppEmbedHeightBounds {
  const rawMin = typeof spec?.min === "number" && Number.isFinite(spec.min) ? Math.round(spec.min) : EMBED_MIN_HEIGHT_PX;
  const rawMax = typeof spec?.max === "number" && Number.isFinite(spec.max) ? Math.round(spec.max) : EMBED_MAX_HEIGHT_PX;
  const min = Math.max(EMBED_MIN_HEIGHT_PX, Math.min(EMBED_MAX_HEIGHT_PX, rawMin));
  const max = Math.max(min, Math.min(EMBED_MAX_HEIGHT_PX, rawMax));
  const rawDef = typeof spec?.default === "number" && Number.isFinite(spec.default) ? Math.round(spec.default) : EMBED_DEFAULT_HEIGHT_PX;
  return { min, max, defaultHeight: clampEmbedHeight(rawDef, min, max) };
}

export function resolveEmbedThrottleMs(raw?: number | null): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return EMBED_DEFAULT_THROTTLE_MS;
  return Math.max(EMBED_MIN_THROTTLE_MS, Math.min(EMBED_MAX_THROTTLE_MS, Math.round(raw)));
}

export function computeReservedEmbedHeight(
  bounds: AppEmbedHeightBounds,
  requestedHeight?: number | null,
  rememberedHeight?: number | null,
): number {
  if (typeof rememberedHeight === "number" && Number.isFinite(rememberedHeight)) {
    return clampEmbedHeight(rememberedHeight, bounds.min, bounds.max);
  }
  if (typeof requestedHeight === "number" && Number.isFinite(requestedHeight)) {
    return clampEmbedHeight(requestedHeight, bounds.min, bounds.max);
  }
  return bounds.defaultHeight;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matchesSchemaType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return isPlainObject(value);
    case "null": return value === null;
    default: return true;
  }
}

function safeRegex(pattern: string): RegExp | null {
  if (pattern.length > 256) return null;
  // Reject obvious nested quantifier constructs that can cause catastrophic backtracking.
  if (/\([^)]*[+*][^)]*\)[+*]/.test(pattern)) return null;
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

function validateNode(
  schema: Record<string, unknown>,
  value: unknown,
  path: string,
  errors: string[],
  depth: number,
): void {
  if (errors.length >= 16) return;
  if (depth > 8) {
    errors.push(`${path}: exceeds maximum schema nesting depth`);
    return;
  }

  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
    return;
  }

  if (Array.isArray(schema.enum)) {
    const serialized = JSON.stringify(value);
    if (!schema.enum.some((option) => JSON.stringify(option) === serialized)) {
      errors.push(`${path}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`);
      return;
    }
  }

  const rawType = schema.type;
  if (typeof rawType === "string") {
    if (!matchesSchemaType(value, rawType)) {
      errors.push(`${path}: expected ${rawType}`);
      return;
    }
  } else if (Array.isArray(rawType)) {
    const allowed = rawType.filter((item): item is string => typeof item === "string");
    if (allowed.length > 0 && !allowed.some((t) => matchesSchemaType(value, t))) {
      errors.push(`${path}: expected one of ${allowed.join(" | ")}`);
      return;
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path}: length must be >= ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${path}: length must be <= ${schema.maxLength}`);
    }
    if (typeof schema.pattern === "string") {
      const re = safeRegex(schema.pattern);
      if (re && !re.test(value)) {
        errors.push(`${path}: does not match pattern ${schema.pattern}`);
      }
    }
    return;
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: must be <= ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      errors.push(`${path}: must be > ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      errors.push(`${path}: must be < ${schema.exclusiveMaximum}`);
    }
    return;
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: must contain at least ${schema.minItems} item(s)`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path}: must contain at most ${schema.maxItems} item(s)`);
    }
    if (isPlainObject(schema.items)) {
      for (let i = 0; i < value.length && errors.length < 16; i += 1) {
        validateNode(schema.items, value[i], `${path}[${i}]`, errors, depth + 1);
      }
    }
    return;
  }

  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !Object.prototype.hasOwnProperty.call(value, reqKey)) {
          errors.push(`${path}.${reqKey}: required`);
        }
      }
    }
    const properties = isPlainObject(schema.properties) ? schema.properties : null;
    for (const [key, propValue] of Object.entries(value)) {
      if (errors.length >= 16) break;
      const propSchema = properties && isPlainObject(properties[key]) ? properties[key] as Record<string, unknown> : null;
      if (propSchema) {
        validateNode(propSchema, propValue, `${path}.${key}`, errors, depth + 1);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: unknown parameter`);
      } else if (isPlainObject(schema.additionalProperties)) {
        validateNode(schema.additionalProperties, propValue, `${path}.${key}`, errors, depth + 1);
      }
    }
  }
}

/** Validates embed params against a bounded JSON Schema object (draft-07 / 2020-12 subset). */
export function validateEmbedParams(
  schema: Record<string, unknown> | null | undefined,
  params: Record<string, unknown>,
): EmbedParamValidationResult {
  if (!isPlainObject(params)) {
    return { ok: false, errors: ["params: must be a JSON object"] };
  }
  if (!schema || !isPlainObject(schema)) {
    return { ok: true, errors: [] };
  }
  const errors: string[] = [];
  validateNode(schema, params, "params", errors, 0);
  return { ok: errors.length === 0, errors };
}

const MAX_MEMOIZED_PARAM_ENTRIES_PER_SCHEMA = 512;
let paramValidationCache = new WeakMap<Record<string, unknown>, Map<string, EmbedParamValidationResult>>();

/**
 * Memoizes schema validation by completed block identity + raw attribute string per schema object,
 * so catalog updates or streaming re-renders never re-validate an unchanged completed block.
 */
export function validateEmbedParamsMemoized(
  cacheKey: string,
  schema: Record<string, unknown> | null | undefined,
  params: Record<string, unknown>,
): EmbedParamValidationResult {
  if (!schema || !isPlainObject(schema)) {
    return validateEmbedParams(schema, params);
  }
  let perSchema = paramValidationCache.get(schema);
  if (!perSchema) {
    perSchema = new Map<string, EmbedParamValidationResult>();
    paramValidationCache.set(schema, perSchema);
  }
  const hit = perSchema.get(cacheKey);
  if (hit) {
    return hit;
  }
  const result = validateEmbedParams(schema, params);
  perSchema.set(cacheKey, result);
  if (perSchema.size > MAX_MEMOIZED_PARAM_ENTRIES_PER_SCHEMA) {
    const oldestKey = perSchema.keys().next().value;
    if (oldestKey !== undefined) perSchema.delete(oldestKey);
  }
  return result;
}

export function resetEmbedParamValidationCache(): void {
  paramValidationCache = new WeakMap<Record<string, unknown>, Map<string, EmbedParamValidationResult>>();
}

function formatSummaryValue(value: unknown): string {
  if (typeof value === "string") return value.length > 36 ? `${value.slice(0, 35)}…` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const shown = value.slice(0, 4).map((item) => (typeof item === "string" || typeof item === "number" ? String(item) : "…"));
    return value.length > 4 ? `${shown.join(", ")} +${value.length - 4}` : shown.join(", ");
  }
  if (isPlainObject(value)) return `{${Object.keys(value).slice(0, 3).join(", ")}}`;
  return "";
}

/** Builds a compact, generic param summary for fallback cards (e.g. `ids: S01, S03`). */
export function formatEmbedParamSummary(params: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (parts.length >= 3) break;
    const formatted = formatSummaryValue(value);
    if (formatted) parts.push(`${key}: ${formatted}`);
  }
  const joined = parts.join(" · ");
  return joined.length > 140 ? `${joined.slice(0, 139)}…` : joined;
}

function isAllowedThumbnailUrl(raw: string, allowedOrigin: string | null): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (trimmed.startsWith("data:image/")) {
    return trimmed.length <= EMBED_MAX_THUMBNAIL_DATA_URI_BYTES && !trimmed.startsWith("data:image/svg");
  }
  if (!allowedOrigin) return false;
  try {
    const resolved = new URL(trimmed, allowedOrigin);
    return resolved.origin === allowedOrigin && (resolved.protocol === "http:" || resolved.protocol === "https:");
  } catch {
    return false;
  }
}

export function sanitizeEmbedSnapshot(
  raw: unknown,
  allowedOrigin: string | null,
  nowMs: number,
): AppEmbedSnapshot | null {
  if (!isPlainObject(raw)) return null;
  const out: AppEmbedSnapshot = { updatedAt: nowMs };
  if (typeof raw.status === "string") {
    const status = raw.status.replace(/\s+/g, " ").trim().slice(0, 160);
    if (status) out.status = status;
  }
  if (typeof raw.progress === "number" && Number.isFinite(raw.progress)) {
    out.progress = Math.max(0, Math.min(100, Math.round(raw.progress * 10) / 10));
  } else if (raw.progress === null) {
    out.progress = null;
  }
  if (typeof raw.summary === "string") {
    const summary = raw.summary.replace(/\s+/g, " ").trim().slice(0, 240);
    if (summary) out.summary = summary;
  }
  if (typeof raw.thumbnailUrl === "string" && isAllowedThumbnailUrl(raw.thumbnailUrl, allowedOrigin)) {
    const trimmed = raw.thumbnailUrl.trim();
    out.thumbnailUrl = trimmed.startsWith("data:image/")
      ? trimmed
      : allowedOrigin ? new URL(trimmed, allowedOrigin).toString() : trimmed;
  }
  if (out.status === undefined && out.progress === undefined && out.summary === undefined && out.thumbnailUrl === undefined) {
    return null;
  }
  return out;
}
