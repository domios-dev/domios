import { msg } from "../../i18n";
import { formatAttachmentMarker, t } from "@codeterm/chat-core";
import { isMac } from "../../lib/keybindings";
import { isGeneralAgent, ORCHESTRATOR_KIND, roleKind } from "../../lib/roleKind";
import type { AgentRole, Tab } from "../../lib/types";
import { resolveAppScope, type ActiveAppInstance } from "../../lib/workspaceApps";
import {
  clampPointToRect,
  SNIP_MIN_SIDE,
  type AreaPoint,
} from "../shared/areaAsk/areaAskModel";

export const APP_ASK_HINT =
  msg("Select an area of the app and ask about it. The app's agent will look at it and fix it.");
export const APP_ASK_INSPECT_TIMEOUT_MS = 600;
export const APP_ASK_TITLE_MAX = 120;
export const APP_ASK_STATE_MAX = 400;
export const APP_ASK_ELEMENT_NAME_MAX = 80;
export const APP_ASK_MAX_ELEMENTS = 20;
export const APP_ASK_QUESTION_MAX = 8000;
export const APP_ASK_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const APP_ASK_NO_SCREENSHOT_NOTE = "Screenshot unavailable — sending region bounds";

export type AppAskShortcutEvent = Pick<
  KeyboardEvent,
  "code" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey"
> & {
  repeat?: boolean;
};

export function isAppAskShortcut(
  event: AppAskShortcutEvent,
  mac: boolean = isMac,
): boolean {
  if (event.repeat) return false;
  if (event.code !== "KeyA" || !event.shiftKey || event.altKey) return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export function appAskShortcutLabel(mac: boolean = isMac): string {
  // i18n-ignore: keyboard shortcut notation
  return mac ? "Cmd+Shift+A" : "Ctrl+Shift+A";
}

export function appAskButtonLabel(mac: boolean = isMac): string {
  return t("Ask about an area ({appAskShortcutLabe})", { appAskShortcutLabe: appAskShortcutLabel(mac) });
}

export interface AppAskFrameSize {
  width: number;
  height: number;
}

export interface AppAskRegion {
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

export interface WindowRegionCaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
}

export interface AppInspectBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AppInspectNode {
  role: string;
  name?: string;
  value?: string;
  states?: string[];
  level?: number;
  agent_id?: string;
  bounds?: AppInspectBounds;
  children?: AppInspectNode[];
}

export interface AppInspectSnapshot {
  url?: string;
  title?: string;
  viewport?: { width: number; height: number };
  tree?: AppInspectNode[];
}

export interface AppAskElement {
  role: string;
  name: string | null;
  agentId: string | null;
}

export interface AppAskElementFilterResult {
  elements: AppAskElement[];
  totalMatched: number;
  truncatedCount: number;
}

export interface AppAskTabCandidate {
  id: string;
  title: string;
  role?: AgentRole | null;
  role_profile?: string | null;
  team_id?: string | null;
  workspace_id?: string | null;
  hidden?: boolean | null;
  protected?: boolean | null;
  remote_peer_id?: string | null;
}

export type AppAskTargetReason =
  | "controller"
  | "owner_tab"
  | "team_orchestrator"
  | "general_fallback";

export interface AppAskTarget {
  tabId: string;
  sendTabId: string;
  label: string;
  reason: AppAskTargetReason;
}

export type AppAskTargetResolution =
  | { status: "owner"; target: AppAskTarget }
  | { status: "unowned"; generalFallback: AppAskTarget | null };

export interface BuildWorkspaceAppAskMessageInput {
  app: Pick<ActiveAppInstance, "app_id" | "slug" | "title" | "state">;
  region: AppAskRegion;
  question: string;
  imagePath?: string | null;
  elements?: readonly AppAskElement[];
  elementsTruncated?: number;
}

const NOISE_ROLES = new Set(["", "generic", "none", "presentation", "document", "rootwebarea"]);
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
];
const HOST_THEME_STATE_KEYS = new Set([
  "theme",
  "vars",
  "themevars",
  "theme_vars",
  "uitheme",
  "ui_theme",
  "hosttheme",
  "host_theme",
  "cssvars",
  "css_vars",
  "themetokens",
  "theme_tokens",
]);
const STATE_STRIP_MAX_DEPTH = 8;

function isHostThemeStateKey(key: string): boolean {
  if (key.startsWith("--ct-") || key.startsWith("__ct_")) return true;
  const normalized = key.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return HOST_THEME_STATE_KEYS.has(normalized);
}

function stripHostThemeState(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value !== "object" || depth >= STATE_STRIP_MAX_DEPTH) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripHostThemeState(item, depth + 1));
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (isHostThemeStateKey(key)) continue;
    const raw = record[key];
    if (raw === undefined) continue;
    const stripped = stripHostThemeState(raw, depth + 1);
    if (
      raw !== null &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      Object.keys(raw as Record<string, unknown>).length > 0 &&
      stripped !== null &&
      typeof stripped === "object" &&
      !Array.isArray(stripped) &&
      Object.keys(stripped as Record<string, unknown>).length === 0
    ) {
      continue;
    }
    out[key] = stripped;
  }
  return out;
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function clampPct(value: number): number {
  return roundTenth(Math.min(100, Math.max(0, value)));
}

function sanitizeInline(value: string | null | undefined, maxChars: number): string {
  if (!value) return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function normalizeAppAskRegion(
  start: AreaPoint,
  end: AreaPoint,
  frameSize: AppAskFrameSize,
  minSide = SNIP_MIN_SIDE,
): AppAskRegion | null {
  if (
    !Number.isFinite(start.x) ||
    !Number.isFinite(start.y) ||
    !Number.isFinite(end.x) ||
    !Number.isFinite(end.y) ||
    !Number.isFinite(frameSize.width) ||
    !Number.isFinite(frameSize.height) ||
    frameSize.width <= 0 ||
    frameSize.height <= 0
  ) {
    return null;
  }
  const frameWidth = Math.round(frameSize.width);
  const frameHeight = Math.round(frameSize.height);
  if (frameWidth <= 0 || frameHeight <= 0) return null;

  const bounds = { x: 0, y: 0, width: frameWidth, height: frameHeight };
  const clampedStart = clampPointToRect(start, bounds);
  const clampedEnd = clampPointToRect(end, bounds);
  const x = Math.round(Math.min(clampedStart.x, clampedEnd.x));
  const y = Math.round(Math.min(clampedStart.y, clampedEnd.y));
  const right = Math.round(Math.max(clampedStart.x, clampedEnd.x));
  const bottom = Math.round(Math.max(clampedStart.y, clampedEnd.y));
  const width = right - x;
  const height = bottom - y;
  if (width < minSide || height < minSide) return null;

  const xPct = clampPct((x / frameWidth) * 100);
  const yPct = clampPct((y / frameHeight) * 100);
  const wPct = clampPct((width / frameWidth) * 100);
  const hPct = clampPct((height / frameHeight) * 100);

  return {
    x,
    y,
    width,
    height,
    frameWidth,
    frameHeight,
    xPct,
    yPct,
    wPct,
    hPct,
  };
}

export function toWindowCaptureRect(
  iframeRect: { left: number; top: number; width: number; height: number },
  region: Pick<AppAskRegion, "x" | "y" | "width" | "height">,
  viewport: { width: number; height: number },
): WindowRegionCaptureRect | null {
  if (
    !Number.isFinite(iframeRect.left) ||
    !Number.isFinite(iframeRect.top) ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return null;
  }
  const left = Math.max(0, Math.min(viewport.width, iframeRect.left + region.x));
  const top = Math.max(0, Math.min(viewport.height, iframeRect.top + region.y));
  const right = Math.max(left, Math.min(viewport.width, iframeRect.left + region.x + region.width));
  const bottom = Math.max(top, Math.min(viewport.height, iframeRect.top + region.y + region.height));
  const width = Math.round(right - left);
  const height = Math.round(bottom - top);
  if (width < 1 || height < 1) return null;
  return {
    x: Math.round(left),
    y: Math.round(top),
    width,
    height,
    viewportWidth: Math.round(viewport.width),
    viewportHeight: Math.round(viewport.height),
  };
}

export function filterInspectElementsInRegion(
  tree: readonly AppInspectNode[] | null | undefined,
  region: Pick<AppAskRegion, "xPct" | "yPct" | "wPct" | "hPct">,
  maxElements = APP_ASK_MAX_ELEMENTS,
): AppAskElementFilterResult {
  if (!Array.isArray(tree) || tree.length === 0 || maxElements <= 0) {
    return { elements: [], totalMatched: 0, truncatedCount: 0 };
  }
  const rx1 = region.xPct;
  const ry1 = region.yPct;
  const rx2 = region.xPct + region.wPct;
  const ry2 = region.yPct + region.hPct;
  if (rx2 <= rx1 || ry2 <= ry1) {
    return { elements: [], totalMatched: 0, truncatedCount: 0 };
  }

  interface ScoredCandidate {
    element: AppAskElement;
    hasAgentId: boolean;
    area: number;
    order: number;
  }

  const collected: ScoredCandidate[] = [];
  let seq = 0;

  const visit = (nodes: readonly AppInspectNode[]) => {
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const bounds = node.bounds;
      if (
        bounds &&
        Number.isFinite(bounds.x) &&
        Number.isFinite(bounds.y) &&
        Number.isFinite(bounds.w) &&
        Number.isFinite(bounds.h) &&
        bounds.w > 0 &&
        bounds.h > 0
      ) {
        const nx1 = bounds.x;
        const ny1 = bounds.y;
        const nx2 = bounds.x + bounds.w;
        const ny2 = bounds.y + bounds.h;
        const overlapW = Math.min(nx2, rx2) - Math.max(nx1, rx1);
        const overlapH = Math.min(ny2, ry2) - Math.max(ny1, ry1);
        if (overlapW > 0 && overlapH > 0) {
          const role = sanitizeInline(node.role, 40) || "element";
          const roleLower = role.toLowerCase();
          const name = sanitizeInline(node.name, APP_ASK_ELEMENT_NAME_MAX) || null;
          const agentId = sanitizeInline(node.agent_id, 80) || null;
          const area = bounds.w * bounds.h;
          const isNoise = !agentId && NOISE_ROLES.has(roleLower);
          const isFullViewportWrapper = !agentId && area >= 9000;
          if (!isNoise && !isFullViewportWrapper && (agentId || name || !NOISE_ROLES.has(roleLower))) {
            collected.push({
              element: { role, name, agentId },
              hasAgentId: Boolean(agentId),
              area,
              order: seq++,
            });
          }
        }
      }
      if (Array.isArray(node.children) && node.children.length > 0) {
        visit(node.children);
      }
    }
  };

  visit(tree);

  collected.sort((a, b) => {
    if (a.hasAgentId !== b.hasAgentId) return a.hasAgentId ? -1 : 1;
    if (Math.abs(a.area - b.area) > 0.01) return a.area - b.area;
    return a.order - b.order;
  });

  const seen = new Set<string>();
  const deduped: AppAskElement[] = [];
  for (const candidate of collected) {
    const key = `${candidate.element.role}\0${candidate.element.name ?? ""}\0${candidate.element.agentId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(candidate.element);
  }

  const elements = deduped.slice(0, maxElements);
  return {
    elements,
    totalMatched: deduped.length,
    truncatedCount: Math.max(0, deduped.length - elements.length),
  };
}

export function formatAppTargetSendTabId(rawTabId: string, peerId?: string | null): string {
  const trimmedPeer = peerId?.trim() || null;
  if (trimmedPeer && !rawTabId.startsWith("mesh:")) {
    return `mesh:${trimmedPeer}/${rawTabId}`;
  }
  return rawTabId;
}

function isLiveTabCandidate(tab: AppAskTabCandidate | undefined): tab is AppAskTabCandidate {
  return Boolean(tab && !tab.hidden);
}

function makeTarget(
  tabId: string,
  label: string,
  reason: AppAskTargetReason,
  peerId?: string | null,
): AppAskTarget {
  return {
    tabId,
    sendTabId: formatAppTargetSendTabId(tabId, peerId),
    label: label.trim() || t("Agent"),
    reason,
  };
}

export function resolveWorkspaceAppAskTarget(
  app: Pick<
    ActiveAppInstance,
    "controller_tab_id" | "controller_tab_title" | "scope" | "bundled_by_team"
  >,
  tabs: readonly AppAskTabCandidate[],
  options?: {
    peerId?: string | null;
    generalTab?: AppAskTabCandidate | null;
    /** `tabs` lists every agent on the app's machine, so an absent controller is gone. */
    completeInventory?: boolean;
  },
): AppAskTargetResolution {
  const peerId = options?.peerId?.trim() || null;
  const byId = new Map<string, AppAskTabCandidate>();
  for (const tab of tabs) {
    byId.set(tab.id, tab);
  }

  // 1. Explicit controller tab.
  if (app.controller_tab_id) {
    const controller = byId.get(app.controller_tab_id);
    if (isLiveTabCandidate(controller)) {
      return {
        status: "owner",
        target: makeTarget(
          controller.id,
          controller.title || app.controller_tab_title || "Agent",
          "controller",
          peerId,
        ),
      };
    }
    if (peerId && !controller && !options?.completeInventory) {
      return {
        status: "owner",
        target: makeTarget(
          app.controller_tab_id,
          app.controller_tab_title || "Agent",
          "controller",
          peerId,
        ),
      };
    }
  }

  // 2. Tab-scoped owner.
  const scope = resolveAppScope(app);
  if (scope.kind === "tab") {
    const ownerTab = byId.get(scope.tab_id);
    if (isLiveTabCandidate(ownerTab)) {
      return {
        status: "owner",
        target: makeTarget(ownerTab.id, ownerTab.title || "Agent", "owner_tab", peerId),
      };
    }
  }

  // 3. Owning team's Orchestrator for team-scoped or team-bundled apps.
  const teamId =
    (scope.kind === "team" ? scope.team_id : null) ??
    (app.bundled_by_team?.trim() || null);
  if (teamId) {
    const orchestrator = tabs.find(
      (tab) =>
        isLiveTabCandidate(tab) &&
        tab.team_id === teamId &&
        roleKind(tab) === ORCHESTRATOR_KIND,
    );
    if (orchestrator) {
      return {
        status: "owner",
        target: makeTarget(
          orchestrator.id,
          orchestrator.title || "Orchestrator",
          "team_orchestrator",
          peerId,
        ),
      };
    }
  }

  // 4. Unowned app: offer General fallback when available.
  const explicitGeneral = options?.generalTab;
  const general =
    (isLiveTabCandidate(explicitGeneral ?? undefined) ? explicitGeneral : null) ??
    tabs.find(
      (tab) =>
        isLiveTabCandidate(tab) &&
        isGeneralAgent(tab) &&
        (peerId ? true : !tab.remote_peer_id),
    ) ??
    null;

  return {
    status: "unowned",
    generalFallback: general
      ? makeTarget(general.id, general.title || t("General", undefined, "agent"), "general_fallback", peerId)
      : null,
  };
}

export function summarizeWorkspaceAppState(
  state: unknown,
  maxChars = APP_ASK_STATE_MAX,
): string | null {
  if (state === null || state === undefined) return null;
  if (typeof state === "string") {
    return sanitizeInline(state, maxChars) || null;
  }
  if (typeof state === "number" || typeof state === "boolean") {
    return String(state);
  }
  if (typeof state !== "object") return null;

  if (!Array.isArray(state)) {
    const cleaned = stripHostThemeState(state) as Record<string, unknown>;
    const keys = Object.keys(cleaned);
    if (keys.length === 0) return null;

    const ordered: Record<string, unknown> = {};
    for (const key of PRIORITY_STATE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(cleaned, key) && cleaned[key] !== undefined) {
        ordered[key] = cleaned[key];
      }
    }
    for (const key of keys) {
      if (!(key in ordered) && cleaned[key] !== undefined) {
        ordered[key] = cleaned[key];
      }
    }
    try {
      const json = JSON.stringify(ordered);
      if (!json || json === "{}") return null;
      return sanitizeInline(json, maxChars) || null;
    } catch {
      return null;
    }
  }

  if (state.length === 0) return null;
  try {
    const json = JSON.stringify(stripHostThemeState(state));
    if (!json || json === "[]") return null;
    return sanitizeInline(json, maxChars) || null;
  } catch {
    return null;
  }
}

export function appAskContextLine(
  app: Pick<ActiveAppInstance, "title">,
  region: Pick<AppAskRegion, "x" | "y" | "width" | "height">,
  elementsCount: number,
): string {
  const parts = [
    `Area ${region.width}×${region.height} at (${region.x}, ${region.y})`,
    sanitizeInline(app.title, 60),
    elementsCount > 0 ? `${elementsCount} ${elementsCount === 1 ? "element" : "elements"}` : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

function formatElementBullet(el: AppAskElement): string {
  const parts = [el.role];
  if (el.name) parts.push(JSON.stringify(el.name));
  if (el.agentId) parts.push(`[data-agent-id=${el.agentId}]`);
  return `- ${parts.join(" ")}`;
}

export function buildWorkspaceAppAskMessage(input: BuildWorkspaceAppAskMessageInput): string {
  const title = sanitizeInline(input.app.title, APP_ASK_TITLE_MAX) || input.app.app_id;
  const slug = sanitizeInline(input.app.slug, 80);
  const appId = sanitizeInline(input.app.app_id, 80);
  const identity = slug ? `\`${slug}\`, \`${appId}\`` : `\`${appId}\``;
  const stateSummary = summarizeWorkspaceAppState(input.app.state);
  const { region } = input;
  const question = input.question.length > APP_ASK_QUESTION_MAX
    ? `${input.question.slice(0, APP_ASK_QUESTION_MAX - 1)}…`
    : input.question;

  const lines: string[] = ["## App area question"];
  const imagePath = input.imagePath?.trim();
  if (imagePath) {
    lines.push(formatAttachmentMarker(imagePath, "image"));
  }
  lines.push(`**App:** ${title} (${identity})`);
  if (stateSummary) {
    lines.push(`**View/State:** ${stateSummary}`);
  }
  lines.push(
    `**Region:** ${region.width}×${region.height} at (${region.x}, ${region.y}) in frame px (${region.xPct}%, ${region.yPct}%, ${region.wPct}%×${region.hPct}% of ${region.frameWidth}×${region.frameHeight})`,
  );

  const elements = input.elements ?? [];
  if (elements.length > 0) {
    lines.push("**Elements in region:**");
    for (const el of elements.slice(0, APP_ASK_MAX_ELEMENTS)) {
      lines.push(formatElementBullet(el));
    }
    const truncated = Math.max(0, input.elementsTruncated ?? 0);
    if (truncated > 0) {
      lines.push(`- … and ${truncated} more`);
    }
  }

  lines.push("**Question:**");
  lines.push(question);
  return lines.join("\n");
}

function randomAskSuffix(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  );
}

export function createAppAskSendId(): string {
  return `app-ask-${randomAskSuffix()}`;
}

export function createAppAskClientToken(): string {
  return `app-ask-send-${randomAskSuffix()}`;
}

export function toWorkspaceAppAgentTab(tab: Tab, title: string): AppAskTabCandidate {
  return {
    id: tab.id,
    title,
    role: tab.role ?? null,
    role_profile: tab.role_profile ?? null,
    team_id: tab.team_id ?? null,
    workspace_id: tab.workspace_id ?? null,
    hidden: tab.hidden ?? null,
    protected: tab.protected ?? null,
    remote_peer_id: tab.remote_peer_id ?? null,
  };
}

export function findLocalGeneralAgentTab(
  tabs: Readonly<Record<string, Tab>> | undefined,
  titleForTab: (tab: Tab) => string,
): AppAskTabCandidate | null {
  if (!tabs) return null;
  for (const tab of Object.values(tabs)) {
    if (!tab || tab.hidden || tab.remote_peer_id) continue;
    if (!tab.agent_type && tab.backing?.kind !== "chat_backend") continue;
    if (isGeneralAgent(tab)) {
      return toWorkspaceAppAgentTab(tab, titleForTab(tab));
    }
  }
  return null;
}
