import { t } from "@codeterm/chat-core";
import type { EmbedEvictionReason } from "./chatEmbedManager";
import type { AppEmbedSnapshot, AppEmbedSpec } from "./chatEmbedParams";
import type { ResolvedChatEmbed } from "./chatEmbedResolver";

export type EmbedHeaderStatusAction = {
  kind: "retry" | "launch";
  label: string;
};

export interface EmbedHeaderStatus {
  tone: "muted" | "warn";
  label: string;
  action?: EmbedHeaderStatusAction;
}

export interface ResolveEmbedHeaderStatusInput {
  hasHost: boolean;
  resolvedStatus: ResolvedChatEmbed["status"];
  readOnly: boolean;
  canLaunch: boolean;
  isLive: boolean;
  bridgeReady: boolean;
  evictionReason: EmbedEvictionReason;
}

/**
 * Decides the optional host header status dot + label.
 * Internal slot states (Active, Idle, Snapshot, Live) are never shown;
 * status appears only while loading or when owner attention/action is needed.
 */
export function resolveEmbedHeaderStatus(input: ResolveEmbedHeaderStatusInput): EmbedHeaderStatus | null {
  if (!input.hasHost) return null;
  switch (input.resolvedStatus) {
    case "loading":
      return { tone: "muted", label: t("Loading…") };
    case "ready":
      if (input.evictionReason === "ready_timeout") {
        return {
          tone: "warn",
          label: t("Couldn't load"),
          action: { kind: "retry", label: t("Retry") },
        };
      }
      if (input.isLive && !input.bridgeReady) {
        return { tone: "muted", label: t("Loading…") };
      }
      return null;
    case "stopped":
      if (!input.readOnly && input.canLaunch) {
        return {
          tone: "muted",
          label: t("App stopped"),
          action: { kind: "launch", label: t("Launch") },
        };
      }
      return { tone: "muted", label: t("App stopped") };
    case "not_installed":
      return { tone: "muted", label: t("Not installed") };
    case "backend_unavailable":
    case "unknown_view":
    case "invalid_params":
      return { tone: "warn", label: t("Couldn't load") };
  }
}

export interface ResolveEmbedPlaceholderInput {
  viewTitle: string;
  snapshot: AppEmbedSnapshot | null;
  humanSummary: string;
  capped: boolean;
}

export interface EmbedPlaceholderContent {
  mode: "snapshot" | "calm";
  title: string;
  status: string | null;
  summary: string | null;
  progress: number | null;
  thumbnailUrl: string | null;
  showActionLabel: string | null;
}

/**
 * Pure decision model for the overflow/offscreen placeholder card.
 * Prefers the last frozen embedState snapshot; otherwise renders a calm card
 * with the view title and optional human summary (never raw params).
 */
export function resolveEmbedPlaceholderContent(input: ResolveEmbedPlaceholderInput): EmbedPlaceholderContent {
  const showActionLabel = input.capped ? t("Show") : null;
  const cleanSummary = input.humanSummary.trim() || null;

  if (input.snapshot) {
    return {
      mode: "snapshot",
      title: input.viewTitle,
      status: input.snapshot.status?.trim() || null,
      summary: input.snapshot.summary?.trim() || cleanSummary,
      progress: typeof input.snapshot.progress === "number" ? input.snapshot.progress : null,
      thumbnailUrl: input.snapshot.thumbnailUrl?.trim() || null,
      showActionLabel,
    };
  }

  return {
    mode: "calm",
    title: input.viewTitle,
    status: null,
    summary: cleanSummary,
    progress: null,
    thumbnailUrl: null,
    showActionLabel,
  };
}

const HUMAN_DISPLAY_KEYS = new Set([
  "displaysummary",
  "summary",
  "title",
  "label",
  "name",
  "heading",
  "caption",
  "subtitle",
]);

const OPAQUE_ID_PREFIXES = new Set([
  "",
  "job",
  "run",
  "task",
  "app",
  "tab",
  "session",
  "workspace",
  "board",
  "peer",
  "user",
  "owner",
  "request",
  "trace",
  "message",
  "msg",
  "client",
  "device",
  "node",
  "instance",
  "item",
  "record",
  "row",
  "object",
  "entity",
  "ref",
  "correlation",
  "attempt",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH_RE = /^[0-9a-f]{12,}$/i;
const SHORT_HUMAN_CODE_RE = /^[A-Z]{1,3}\d{1,4}$/;
const KEBAB_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;
const TEMPLATE_PLACEHOLDER_RE = /\{([a-zA-Z0-9_.-]+)\}/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanSingleLine(raw: string, maxLen: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

function isHumanDisplayText(raw: string): boolean {
  const s = raw.replace(/\s+/g, " ").trim();
  if (!s || s.length > 64) return false;
  if (s.includes("_") || s.includes(":") || s.includes("/") || s.includes("\\")) return false;
  if (s.includes("{") || s.includes("}") || s.includes("[") || s.includes("]")) return false;
  if (UUID_RE.test(s) || HEX_HASH_RE.test(s) || KEBAB_SLUG_RE.test(s)) return false;
  // Require human phrasing (whitespace) or a clean capitalized word (not lowercase technical slugs like "p95", "t1", "teaser").
  if (/\s/.test(s)) return /^[A-Za-z0-9]/.test(s);
  return /^[A-Z][a-z]{2,}$/.test(s);
}

function isHumanLabelKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    HUMAN_DISPLAY_KEYS.has(lower)
    || lower.endsWith("title")
    || lower.endsWith("name")
    || lower.endsWith("label")
  );
}

function humanizeEntityPrefix(prefix: string): string {
  const spaced = prefix
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!spaced) return "";
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function readSchemaPropertyTitle(
  view: Pick<AppEmbedSpec, "params"> | null | undefined,
  key: string,
): string | null {
  const schema = view?.params;
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return null;
  const prop = schema.properties[key];
  if (!isPlainObject(prop) || typeof prop.title !== "string") return null;
  const title = cleanSingleLine(prop.title, 32);
  return title || null;
}

function readManifestSummaryTemplate(
  view: Pick<AppEmbedSpec, "summary" | "params"> | null | undefined,
): string | null {
  if (typeof view?.summary === "string" && view.summary.trim()) {
    return view.summary.trim();
  }
  const schema = view?.params;
  if (isPlainObject(schema)) {
    const xSummary = schema["x-summary"];
    if (typeof xSummary === "string" && xSummary.trim()) return xSummary.trim();
  }
  return null;
}

function renderManifestSummary(template: string, params: Record<string, unknown>): string {
  if (!template.includes("{")) {
    return cleanSingleLine(template, 120);
  }
  let missing = false;
  const rendered = template.replace(TEMPLATE_PLACEHOLDER_RE, (_match, key: string) => {
    const val = params[key];
    if (typeof val === "string") {
      const cleaned = val.replace(/\s+/g, " ").trim();
      if (cleaned) return cleaned;
    } else if (typeof val === "number" && Number.isFinite(val)) {
      return String(val);
    }
    missing = true;
    return "";
  });
  if (missing || rendered.includes("{") || rendered.includes("}")) return "";
  return cleanSingleLine(rendered, 120);
}

/**
 * Formats a concise human-readable summary for a placeholder or fallback card
 * (e.g. "Shot S05", "Night Skyline"), preferring manifest-supplied summaries
 * and falling back to "" rather than ever exposing raw key: value params.
 */
export function formatHumanEmbedSummary(
  params: Record<string, unknown>,
  view?: Pick<AppEmbedSpec, "summary" | "params"> | null,
): string {
  const manifestTemplate = readManifestSummaryTemplate(view);
  if (manifestTemplate) {
    const fromManifest = renderManifestSummary(manifestTemplate, params);
    if (fromManifest) return fromManifest;
  }

  if (!isPlainObject(params)) return "";

  const displayParts: string[] = [];
  const entityParts: string[] = [];

  for (const [key, value] of Object.entries(params)) {
    if (typeof value !== "string") continue;
    const trimmed = value.replace(/\s+/g, " ").trim();
    if (!trimmed) continue;

    if (isHumanLabelKey(key)) {
      if (isHumanDisplayText(trimmed)) {
        displayParts.push(trimmed);
      }
      continue;
    }

    const schemaTitle = readSchemaPropertyTitle(view, key);
    if (schemaTitle) {
      if (SHORT_HUMAN_CODE_RE.test(trimmed)) {
        entityParts.push(`${schemaTitle} ${trimmed}`);
        continue;
      }
      if (isHumanDisplayText(trimmed)) {
        displayParts.push(trimmed);
        continue;
      }
    }

    if (key.endsWith("Id") && key.length > 2) {
      const rawPrefix = key.slice(0, -2);
      if (!OPAQUE_ID_PREFIXES.has(rawPrefix.toLowerCase())) {
        const label = humanizeEntityPrefix(rawPrefix);
        if (label && SHORT_HUMAN_CODE_RE.test(trimmed)) {
          entityParts.push(`${label} ${trimmed}`);
          continue;
        }
        if (label && isHumanDisplayText(trimmed)) {
          entityParts.push(`${label} ${trimmed}`);
          continue;
        }
      }
      continue;
    }

    if (isHumanDisplayText(trimmed)) {
      displayParts.push(trimmed);
    }
  }

  const combined: string[] = [];
  for (const part of [...displayParts, ...entityParts]) {
    if (combined.length >= 2) break;
    if (!combined.includes(part)) combined.push(part);
  }
  return cleanSingleLine(combined.join(" · "), 100);
}
