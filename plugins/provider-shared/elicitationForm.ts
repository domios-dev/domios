import type { JsonValue } from "@codeterm/plugin-sdk";

export interface ElicitationField {
  name: string;
  type: "string" | "number" | "integer" | "boolean" | "array";
  title?: string;
  description?: string;
  required?: boolean;
  enum?: string[];
  enumNames?: string[];
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  default?: JsonValue;
}

type Json = Record<string, unknown>;
const MAX_FIELDS = 32;
const MAX_CHOICES = 64;
const FORMATS = ["email", "uri", "date", "date-time", "password"];

const record = (value: unknown): Json => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};

function shown(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();
  return clean ? clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean : undefined;
}

const count = (value: unknown): number | undefined => {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
};
const finite = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Absent means the field takes free text; null means it names choices that cannot be shown. */
function choices(spec: Json): Pick<ElicitationField, "enum" | "enumNames"> | null | undefined {
  const titled = Array.isArray(spec.oneOf) ? spec.oneOf : Array.isArray(spec.anyOf) ? spec.anyOf : undefined;
  if (titled) {
    const options = titled.map(record);
    if (!options.length || options.length > MAX_CHOICES || options.some(option => typeof option.const !== "string")) return null;
    return {enum: options.map(option => option.const as string), enumNames: options.map(option => shown(option.title, 128) ?? option.const as string)};
  }
  if (spec.enum === undefined) return undefined;
  if (!Array.isArray(spec.enum) || !spec.enum.length || spec.enum.length > MAX_CHOICES || !spec.enum.every(entry => typeof entry === "string")) return null;
  const values = spec.enum as string[];
  const names = Array.isArray(spec.enumNames) && spec.enumNames.length === values.length ? spec.enumNames : undefined;
  return {enum: values, ...(names ? {enumNames: names.map((name, index) => shown(name, 128) ?? values[index])} : {})};
}

function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

function field(name: string, spec: Json, required: boolean): ElicitationField | undefined {
  const common = defined({name, title: shown(spec.title, 128), description: shown(spec.description, 256), required: required || undefined});
  switch (spec.type) {
    case "string": {
      const options = choices(spec);
      if (options === null) return undefined;
      const fallback = typeof spec.default === "string" && (!options?.enum || options.enum.includes(spec.default)) ? spec.default : undefined;
      return defined({...common, type: "string" as const, ...options, default: fallback,
        format: FORMATS.includes(String(spec.format)) ? String(spec.format) : undefined,
        minLength: count(spec.minLength), maxLength: count(spec.maxLength)});
    }
    case "number": case "integer":
      return defined({...common, type: spec.type, minimum: finite(spec.minimum), maximum: finite(spec.maximum), default: finite(spec.default)});
    case "boolean":
      return defined({...common, type: "boolean" as const, default: typeof spec.default === "boolean" ? spec.default : undefined});
    case "array": {
      const options = choices(record(spec.items));
      if (!options) return undefined;
      const preset = Array.isArray(spec.default) ? spec.default.filter((entry): entry is string => options.enum!.includes(entry as string)) : undefined;
      return defined({...common, type: "array" as const, ...options, minItems: count(spec.minItems), maxItems: count(spec.maxItems), default: preset});
    }
    default: return undefined;
  }
}

/** The fields a person can fill in, or undefined when any part of the form could not be shown faithfully. */
export function elicitationFields(schema: unknown): ElicitationField[] | undefined {
  const form = record(schema);
  const properties = record(form.properties);
  const names = Object.keys(properties);
  const required = Array.isArray(form.required) ? form.required.map(String) : [];
  if (names.length > MAX_FIELDS || names.some(name => !name || name.length > 128) || required.some(name => !names.includes(name))) return undefined;
  const fields = names.map(name => field(name, record(properties[name]), required.includes(name)));
  return fields.every((entry): entry is ElicitationField => entry !== undefined) ? fields : undefined;
}

function problem(spec: ElicitationField, value: unknown): string | undefined {
  const label = spec.title ?? spec.name;
  const outside = (size: number, low: number | undefined, high: number | undefined) => low !== undefined && size < low || high !== undefined && size > high;
  switch (spec.type) {
    case "string":
      if (typeof value !== "string" || spec.required && !value.trim()) return `${label} needs text.`;
      if (spec.enum && !spec.enum.includes(value)) return `${label} must be one of the listed choices.`;
      return outside(value.length, spec.minLength, spec.maxLength) ? `${label} has the wrong length.` : undefined;
    case "number": case "integer":
      if (typeof value !== "number" || !Number.isFinite(value)) return `${label} needs a number.`;
      if (spec.type === "integer" && !Number.isSafeInteger(value)) return `${label} needs a whole number.`;
      return outside(value, spec.minimum, spec.maximum) ? `${label} is outside the allowed range.` : undefined;
    case "boolean": return typeof value === "boolean" ? undefined : `${label} needs yes or no.`;
    case "array":
      if (!Array.isArray(value) || value.some(entry => !spec.enum!.includes(entry)) || new Set(value).size !== value.length) return `${label} must use the listed choices.`;
      return outside(value.length, spec.minItems, spec.maxItems) ? `${label} has the wrong number of choices.` : undefined;
  }
}

/** Only the declared fields, each checked against the form; the first problem is returned in plain words. */
export function elicitationContent(fields: readonly ElicitationField[], raw: unknown): {content: Record<string, JsonValue>} | {problem: string} {
  const given = record(raw);
  const content: Record<string, JsonValue> = {};
  for (const spec of fields) {
    const value = given[spec.name];
    if (value === undefined || value === null) {
      if (spec.required) return {problem: `${spec.title ?? spec.name} is required.`};
      continue;
    }
    const found = problem(spec, value);
    if (found) return {problem: found};
    content[spec.name] = value as JsonValue;
  }
  return {content};
}

/** A link that may be opened from a chat: https, or http on this computer only, with no hidden sign-in part. */
export function safeLink(raw: unknown): {url: string; host: string} | undefined {
  const url = typeof raw === "string" ? raw.trim() : "";
  if (!url || url.length > 4096 || /[\x00-\x20\x7f\\]/.test(url)) return undefined;
  const match = /^(https?):\/\/((\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?)(?:[/?#].*)?$/i.exec(url);
  if (!match || match[4] && (Number(match[4]) < 1 || Number(match[4]) > 65535)) return undefined;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(match[3].toLowerCase());
  return match[1].toLowerCase() === "https" || local ? {url, host: match[2]} : undefined;
}
