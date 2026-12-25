import { formatAttachmentMarker, parseAttachmentMarkers } from "./attachmentMarker";
import { buildDomiosMessage, parseDomiosMessage } from "./domios";
import type { MessageSegment } from "./envelope";
import { t, tp } from "./i18n";
import type { ChatAttachment, ChatOrigin } from "./types";

export const APP_AREA_QUESTION_CONTEXT = "area-question";

const CONTEXT_OPEN = "<app-area-context>";
const CONTEXT_CLOSE = "</app-area-context>";
const MAX_QUESTION_CHARS = 8000;
const MAX_ELEMENTS = 20;
const MAX_ELEMENT_ROLE_CHARS = 40;
const MAX_ELEMENT_NAME_CHARS = 80;
const MAX_ELEMENT_AGENT_ID_CHARS = 80;
const MAX_STATE_JSON_CHARS = 1200;

const PRIORITY_STATE_KEYS = [
  "view",
  "route",
  "page",
  "tab",
  "mode",
  "section",
  "selection",
  "selected",
  "summary",
  "status",
  "title",
] as const;

const HIDDEN_STATE_KEYS = new Set([
  "theme",
  "thememode",
  "themename",
  "themetokens",
  "colorscheme",
  "appearance",
  "palette",
  "darkmode",
  "isdark",
  "tokens",
  "cssvars",
  "accent",
  "accentcolor",
  "fontfamily",
  "fontsize",
  "uifontscale",
  "schema",
  "protocol",
  "protocolversion",
  "host",
  "domios",
  "appid",
  "controllertabid",
  "controllertabtitle",
  "openhandles",
  "isremotemesh",
  "embed",
  "windowmode",
  "peerid",
  "workspaceid",
]);

export type AppChatOrigin = Extract<ChatOrigin, { kind: "app" }>;

export interface AppAreaQuestionRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  frameWidth: number;
  frameHeight: number;
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
}

export interface AppAreaQuestionElement {
  role: string;
  name: string | null;
  agentId: string | null;
}

export interface AppAreaQuestionStateRow {
  key: string;
  label: string;
  value: string;
}

export interface ComposeAppAreaQuestionInput {
  appId: string;
  slug?: string | null;
  title: string;
  icon?: string | null;
  question: string;
  region: AppAreaQuestionRegion;
  elements?: readonly AppAreaQuestionElement[];
  elementsTruncated?: number;
  state?: unknown;
  screenshotPath?: string | null;
}

export interface ParsedAppAreaQuestion {
  question: string;
  imagePath: string | null;
  imageAttachment: ChatAttachment | null;
  region: AppAreaQuestionRegion | null;
  regionRaw: string | null;
  elements: AppAreaQuestionElement[];
  elementsTruncated: number;
  state: unknown;
}

export interface AppAreaQuestionCardModel {
  appId: string;
  appSlug: string | null;
  appTitle: string;
  appIcon: string | null;
  badge: string;
  question: string;
  image: { path: string; attachment: ChatAttachment | null } | null;
  detailsCollapsedByDefault: true;
  detailsSummary: string;
  region: AppAreaQuestionRegion | null;
  regionSummary: string | null;
  elements: AppAreaQuestionElement[];
  elementsTruncated: number;
  stateRows: AppAreaQuestionStateRow[];
  hasDetails: boolean;
}

function normalizedKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
}

export function isHiddenAppStateKey(key: string): boolean {
  return HIDDEN_STATE_KEYS.has(normalizedKey(key));
}

function sanitizeInline(value: string | null | undefined, maxChars: number): string {
  if (!value) return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function sanitizeAgentId(value: string | null | undefined): string {
  if (!value) return "";
  return sanitizeInline(value.replace(/[\[\]<>]/g, ""), MAX_ELEMENT_AGENT_ID_CHARS);
}

function formatPct(value: number): string {
  const clamped = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
  const rounded = Math.round(clamped * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

function escapeClosingTagInJson(json: string): string {
  return json.replace(/<\//g, "<\\/");
}

export function filterAppAreaState(state: unknown): unknown {
  if (state === null || state === undefined) return null;
  if (typeof state === "boolean" || typeof state === "number") return state;
  if (typeof state === "string") {
    const clean = sanitizeInline(state, MAX_STATE_JSON_CHARS);
    return clean || null;
  }
  if (Array.isArray(state)) {
    return state.length > 0 ? state : null;
  }
  if (typeof state !== "object") return null;

  const record = state as Record<string, unknown>;
  const orderedKeys: string[] = [];
  for (const key of PRIORITY_STATE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key) && !isHiddenAppStateKey(key)) {
      orderedKeys.push(key);
    }
  }
  for (const key of Object.keys(record).sort()) {
    if (!isHiddenAppStateKey(key) && !orderedKeys.includes(key)) {
      orderedKeys.push(key);
    }
  }
  const kept: Record<string, unknown> = {};
  for (const key of orderedKeys) {
    const value = record[key];
    if (value === null || value === undefined) continue;
    kept[key] = value;
  }
  return Object.keys(kept).length > 0 ? kept : null;
}

function serializeFilteredState(state: unknown): string | null {
  const filtered = filterAppAreaState(state);
  if (filtered === null || filtered === undefined) return null;
  if (typeof filtered === "boolean" || typeof filtered === "number") return String(filtered);
  if (typeof filtered === "string") {
    return escapeClosingTagInJson(JSON.stringify(filtered));
  }
  if (Array.isArray(filtered)) {
    try {
      const encoded = escapeClosingTagInJson(JSON.stringify(filtered));
      return encoded.length <= MAX_STATE_JSON_CHARS ? encoded : null;
    } catch {
      return null;
    }
  }
  if (typeof filtered === "object") {
    const record = filtered as Record<string, unknown>;
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      kept[key] = value;
      try {
        if (JSON.stringify(kept).length > MAX_STATE_JSON_CHARS) {
          delete kept[key];
        }
      } catch {
        delete kept[key];
      }
    }
    if (Object.keys(kept).length === 0) return null;
    return escapeClosingTagInJson(JSON.stringify(kept));
  }
  return null;
}

export function formatAppStateLabel(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!spaced) return key;
  const words = spaced.split(" ").map((word, index) => {
    if (/^[A-Z]{2,}$/.test(word)) return word;
    const lower = word.toLowerCase();
    return index === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
  });
  return words.join(" ");
}

export function formatAppStateValue(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") {
    const clean = value.replace(/\s+/g, " ").trim();
    return clean || "—";
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "None";
    if (depth >= 2) return `${value.length} ${value.length === 1 ? "item" : "items"}`;
    const items = value
      .slice(0, 6)
      .map((entry) => formatAppStateValue(entry, depth + 1))
      .filter((entry) => entry && entry !== "—");
    if (items.length === 0) return `${value.length} ${value.length === 1 ? "item" : "items"}`;
    const joined = items.join(", ");
    return value.length > 6 ? `${joined}, +${value.length - 6} more` : joined;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([k, v]) => !isHiddenAppStateKey(k) && v !== null && v !== undefined,
    );
    if (entries.length === 0) return "—";
    if (depth >= 2) return `${entries.length} ${entries.length === 1 ? "field" : "fields"}`;
    const parts = entries
      .slice(0, 5)
      .map(([k, v]) => `${formatAppStateLabel(k)}: ${formatAppStateValue(v, depth + 1)}`);
    return entries.length > 5 ? `${parts.join(" · ")} · +${entries.length - 5} more` : parts.join(" · ");
  }
  return String(value);
}

export function formatAppStateRows(state: unknown): AppAreaQuestionStateRow[] {
  const filtered = filterAppAreaState(state);
  if (filtered === null || filtered === undefined) return [];
  if (typeof filtered === "object" && !Array.isArray(filtered)) {
    const rows: AppAreaQuestionStateRow[] = [];
    for (const [key, value] of Object.entries(filtered as Record<string, unknown>)) {
      if (isHiddenAppStateKey(key) || value === null || value === undefined) continue;
      rows.push({
        key,
        label: formatAppStateLabel(key),
        value: formatAppStateValue(value),
      });
    }
    return rows;
  }
  return [
    {
      key: "state",
      // i18n-ignore: structured app-area question prompt label sent to agent
      label: "State",
      value: formatAppStateValue(filtered),
    },
  ];
}

export function composeAppAreaQuestionBody(input: Omit<ComposeAppAreaQuestionInput, "appId" | "slug" | "title" | "icon">): string {
  const trimmedQuestion = input.question.trim();
  const question =
    trimmedQuestion.length > MAX_QUESTION_CHARS
      ? `${trimmedQuestion.slice(0, MAX_QUESTION_CHARS - 1)}…`
      : trimmedQuestion;

  const sections: string[] = [question];
  const screenshotPath = input.screenshotPath?.trim();
  if (screenshotPath && !/[\u0000-\u001f\u007f]/.test(screenshotPath)) {
    sections.push(formatAttachmentMarker(screenshotPath, "image"));
  }

  const { region } = input;
  const contextLines: string[] = [
    `region: ${region.width}×${region.height} at (${region.x}, ${region.y}) in ${region.frameWidth}×${region.frameHeight} (${formatPct(region.xPct)}, ${formatPct(region.yPct)}, ${formatPct(region.wPct)}×${formatPct(region.hPct)})`,
  ];

  const serializedState = serializeFilteredState(input.state);
  if (serializedState) {
    contextLines.push(`state: ${serializedState}`);
  }

  const elements = input.elements ?? [];
  if (elements.length > 0) {
    contextLines.push("elements:");
    for (const el of elements.slice(0, MAX_ELEMENTS)) {
      const role = sanitizeInline(el.role, MAX_ELEMENT_ROLE_CHARS) || "element";
      const parts = [role];
      const name = sanitizeInline(el.name, MAX_ELEMENT_NAME_CHARS);
      if (name) parts.push(escapeClosingTagInJson(JSON.stringify(name)));
      const agentId = sanitizeAgentId(el.agentId);
      if (agentId) parts.push(`[data-agent-id=${agentId}]`);
      contextLines.push(`- ${parts.join(" ")}`);
    }
    const extra = Math.max(0, input.elementsTruncated ?? 0) + Math.max(0, elements.length - MAX_ELEMENTS);
    if (extra > 0) {
      contextLines.push(`- ... and ${extra} more`);
    }
  }

  sections.push(`${CONTEXT_OPEN}\n${contextLines.join("\n")}\n${CONTEXT_CLOSE}`);
  return sections.join("\n\n");
}

export function composeAppAreaQuestionFrame(input: ComposeAppAreaQuestionInput): string {
  const attrs: Record<string, string> = {
    from: "app",
    context: APP_AREA_QUESTION_CONTEXT,
  };
  const slug = input.slug?.trim();
  if (slug) attrs.app = slug;
  const appId = input.appId.trim();
  if (appId) attrs.app_id = appId;
  const title = input.title.replace(/[\[\]]/g, "").trim();
  if (title) attrs.title = title;
  const icon = input.icon?.trim();
  if (icon) attrs.icon = icon;

  return buildDomiosMessage(attrs, composeAppAreaQuestionBody(input));
}

const REGION_RE =
  /^(\d+)[×x](\d+)\s+at\s+\((\d+),\s*(\d+)\)\s+in\s+(\d+)[×x](\d+)\s+\(([0-9.]+)%,\s*([0-9.]+)%,\s*([0-9.]+)%[×x]([0-9.]+)%\)$/;
const TRUNCATED_RE = /^-\s*(?:\.\.\.|…)\s+and\s+(\d+)\s+more$/i;

function parseRegionLine(raw: string): AppAreaQuestionRegion | null {
  const match = REGION_RE.exec(raw.trim());
  if (!match) return null;
  const [, width, height, x, y, frameWidth, frameHeight, xPct, yPct, wPct, hPct] = match;
  return {
    x: Number(x),
    y: Number(y),
    width: Number(width),
    height: Number(height),
    frameWidth: Number(frameWidth),
    frameHeight: Number(frameHeight),
    xPct: Number(xPct),
    yPct: Number(yPct),
    wPct: Number(wPct),
    hPct: Number(hPct),
  };
}

function parseElementLine(line: string): AppAreaQuestionElement | null {
  let rest = line.replace(/^-\s+/, "").trim();
  if (!rest) return null;

  let agentId: string | null = null;
  const agentMatch = /\s+\[data-agent-id=([^\]]+)\]$/.exec(rest);
  if (agentMatch) {
    agentId = agentMatch[1].trim() || null;
    rest = rest.slice(0, agentMatch.index).trimEnd();
  }

  const spaceIdx = rest.indexOf(" ");
  if (spaceIdx < 0) {
    return { role: rest, name: null, agentId };
  }
  const role = rest.slice(0, spaceIdx).trim();
  const rawName = rest.slice(spaceIdx + 1).trim();
  let name: string | null = null;
  if (rawName) {
    if (rawName.startsWith('"') && rawName.endsWith('"')) {
      try {
        const decoded: unknown = JSON.parse(rawName);
        name = typeof decoded === "string" ? decoded : rawName.slice(1, -1);
      } catch {
        name = rawName.slice(1, -1);
      }
    } else {
      name = rawName;
    }
  }
  return { role: role || "element", name, agentId };
}

function parseContextBlock(block: string): {
  region: AppAreaQuestionRegion | null;
  regionRaw: string | null;
  elements: AppAreaQuestionElement[];
  elementsTruncated: number;
  state: unknown;
} {
  let region: AppAreaQuestionRegion | null = null;
  let regionRaw: string | null = null;
  const elements: AppAreaQuestionElement[] = [];
  let elementsTruncated = 0;
  let state: unknown = null;
  let inElements = false;

  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (inElements) {
      if (line.startsWith("- ")) {
        const trunc = TRUNCATED_RE.exec(line);
        if (trunc) {
          elementsTruncated = Number(trunc[1]) || 0;
          continue;
        }
        const parsedEl = parseElementLine(line);
        if (parsedEl) elements.push(parsedEl);
        continue;
      }
      inElements = false;
    }
    if (line.startsWith("region:")) {
      const value = line.slice("region:".length).trim();
      regionRaw = value || null;
      region = parseRegionLine(value);
    } else if (line.startsWith("state:")) {
      const rawState = line.slice("state:".length).trim();
      if (rawState) {
        try {
          state = JSON.parse(rawState);
        } catch {
          state = rawState;
        }
      }
    } else if (line === "elements:") {
      inElements = true;
    }
  }

  return { region, regionRaw, elements, elementsTruncated, state };
}

export function parseAppAreaQuestionBody(
  body: string,
  options?: {
    attachments?: readonly ChatAttachment[];
    segments?: readonly MessageSegment[];
  },
): ParsedAppAreaQuestion {
  const trimmedEnd = body.trimEnd();
  let questionRegion = body;
  let parsedContext: ReturnType<typeof parseContextBlock> = {
    region: null,
    regionRaw: null,
    elements: [],
    elementsTruncated: 0,
    state: null,
  };

  if (trimmedEnd.endsWith(CONTEXT_CLOSE)) {
    const openIdx = trimmedEnd.lastIndexOf(CONTEXT_OPEN);
    if (openIdx >= 0) {
      const inner = trimmedEnd.slice(openIdx + CONTEXT_OPEN.length, trimmedEnd.length - CONTEXT_CLOSE.length).trim();
      parsedContext = parseContextBlock(inner);
      questionRegion = trimmedEnd.slice(0, openIdx).trimEnd();
    }
  }

  let imagePath: string | null = null;
  for (const seg of options?.segments ?? []) {
    if (seg.type === "attachment" && seg.kind === "image" && seg.path.trim()) {
      imagePath = seg.path.trim();
      break;
    }
  }

  const markerScan = parseAttachmentMarkers(questionRegion);
  if (!imagePath) {
    const imageMarker = markerScan.attachments.find((item) => item.kind === "image" && item.path.trim());
    if (imageMarker) imagePath = imageMarker.path.trim();
  }

  const attachments = options?.attachments ?? [];
  let imageAttachment: ChatAttachment | null = null;
  if (imagePath) {
    imageAttachment = attachments.find((item) => item.path === imagePath) ?? null;
  } else {
    const firstImage = attachments.find((item) => item.mimeType?.startsWith("image/")) ?? null;
    if (firstImage) {
      imageAttachment = firstImage;
      imagePath = firstImage.path ?? null;
    }
  }

  const question = markerScan.text.trim();

  return {
    question,
    imagePath,
    imageAttachment,
    region: parsedContext.region,
    regionRaw: parsedContext.regionRaw,
    elements: parsedContext.elements,
    elementsTruncated: parsedContext.elementsTruncated,
    state: parsedContext.state,
  };
}

export function parseAppAreaQuestionFrame(wire: string): {
  origin: AppChatOrigin;
  parsed: ParsedAppAreaQuestion;
} | null {
  const frame = parseDomiosMessage(wire);
  if (!frame || frame.attrs.from !== "app") return null;
  const context = frame.attrs.context;
  if (context !== APP_AREA_QUESTION_CONTEXT) return null;
  const appId = frame.attrs.app_id || frame.attrs.app || "";
  if (!appId && !frame.attrs.title) return null;
  const origin: AppChatOrigin = {
    kind: "app",
    context,
    appId,
    ...(frame.attrs.app ? { slug: frame.attrs.app } : {}),
    title: frame.attrs.title || frame.attrs.label || frame.attrs.app || appId,
    ...(frame.attrs.icon ? { icon: frame.attrs.icon } : {}),
  };
  return { origin, parsed: parseAppAreaQuestionBody(frame.body) };
}

export function formatRegionSummary(region: AppAreaQuestionRegion | null, raw: string | null): string | null {
  if (region) {
    // i18n-ignore: structured coordinate summary sent in app-area question prompt to agent
    return `${region.width}×${region.height} at (${region.x}, ${region.y}) · ${formatPct(region.xPct)}, ${formatPct(region.yPct)}, ${formatPct(region.wPct)}×${formatPct(region.hPct)} of ${region.frameWidth}×${region.frameHeight}`;
  }
  return raw?.trim() || null;
}

export function buildAppAreaQuestionCardModel(
  origin: AppChatOrigin,
  body: string,
  options?: {
    attachments?: readonly ChatAttachment[];
    segments?: readonly MessageSegment[];
  },
): AppAreaQuestionCardModel {
  const parsed = parseAppAreaQuestionBody(body, options);
  const stateRows = formatAppStateRows(parsed.state);
  const regionSummary = formatRegionSummary(parsed.region, parsed.regionRaw);
  const totalElements = parsed.elements.length + parsed.elementsTruncated;

  const summaryParts: string[] = [];
  if (parsed.region) {
    summaryParts.push(`${parsed.region.width}×${parsed.region.height}`);
  }
  if (totalElements > 0) {
    summaryParts.push(tp("{count} element", "{count} elements", totalElements));
  }
  if (stateRows.length > 0) {
    summaryParts.push(tp("{count} field", "{count} fields", stateRows.length));
  }

  return {
    appId: origin.appId,
    appSlug: origin.slug ?? null,
    appTitle: origin.title.trim() || origin.slug || origin.appId || t("App"),
    appIcon: origin.icon ?? null,
    badge: t("Area question"),
    question: parsed.question,
    image:
      parsed.imagePath || parsed.imageAttachment
        ? { path: parsed.imagePath ?? parsed.imageAttachment?.path ?? "", attachment: parsed.imageAttachment }
        : null,
    detailsCollapsedByDefault: true,
    detailsSummary: summaryParts.join(" · "),
    region: parsed.region,
    regionSummary,
    elements: parsed.elements,
    elementsTruncated: parsed.elementsTruncated,
    stateRows,
    hasDetails: Boolean(regionSummary || parsed.elements.length > 0 || stateRows.length > 0),
  };
}
