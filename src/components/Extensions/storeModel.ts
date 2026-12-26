import type { Tab, Team, Workspace } from "../../lib/types";
import type {
  ActiveAppInstance,
  AppChannelCatalogStatus,
  AppScope,
  AvailableChannelApp,
  CoreAppAudience,
  SavedWorkspaceApp,
  WorkspaceAppSource,
} from "../../lib/workspaceApps";
import type { TemplateSummary } from "../../lib/teamTemplates/startModel";
import type { CatalogEntry } from "./pluginCatalog";
import { capabilityKeys } from "./pluginCatalog";
import { pluginCapabilityLabel } from "./CapabilityChip";
import type { ChannelRecord } from "./types";
import { msg, t, tp } from "../../i18n";

export type StoreSection = "apps" | "teams" | "plugins";
export type AppsFilter = "all" | "running" | "general" | "teams" | "agents";
export type TeamsFilter = "all" | "yours" | "templates";
export type CardStatusKind = "running" | "stopped" | "needs_setup" | "idle" | "error";

export const CORE_CHANNEL = "codeterm-core";
export const PLUGINS_CHANNEL = "codeterm-plugins";
export const PROTECTED_CHANNELS = new Set([CORE_CHANNEL, PLUGINS_CHANNEL]);

export function sectionTitle(section: StoreSection): string {
  switch (section) {
    case "apps":
      return t("Apps");
    case "teams":
      return t("Teams");
    case "plugins":
      return t("Plugins");
  }
}

export function sectionSearchPlaceholder(section: StoreSection): string {
  switch (section) {
    case "apps":
      return t("Search apps…");
    case "teams":
      return t("Search teams…");
    case "plugins":
      return t("Search plugins…");
  }
}

export function isOfficialPlugin(entry: CatalogEntry): boolean {
  return entry.verified || entry.system || entry.channel === CORE_CHANNEL || entry.channel === PLUGINS_CHANNEL;
}

export function pluginPublisherName(entry: CatalogEntry): string {
  // i18n-ignore: Domios product brand name
  if (isOfficialPlugin(entry)) return "Domios";
  if (entry.dev) return t("Workspace");
  if (entry.channel) return entry.channel;
  return t("Community");
}

export function pluginVersionText(entry: CatalogEntry, updateAvailable = entry.updateAvailable): string {
  if (updateAvailable && entry.version && entry.remoteVersion && entry.version !== entry.remoteVersion) {
    return `${entry.version} → ${entry.remoteVersion}`;
  }
  const version = entry.version ?? entry.remoteVersion ?? "";
  return version ? `v${version}` : "";
}

export function pluginAddsSummary(entry: CatalogEntry): string | null {
  const keys = capabilityKeys(entry.capabilities);
  if (keys.length === 0) return null;
  const labels = keys.slice(0, 3).map((key) => pluginCapabilityLabel(key));
  return t("Adds: {items}", { items: labels.join(", ") });
}

const PLUGIN_SUMMARY_FALLBACKS: Readonly<Record<string, string>> = {
  claude: msg("Run Anthropic's Claude Code agent in any tab."),
  codex: msg("Run OpenAI's Codex agent in any tab."),
  cursor: msg("Run Cursor's coding agent in any tab."),
  opencode: msg("Run OpenCode's open-source agent in any tab."),
  acp: msg("Connect external agents over the Agent Client Protocol."),
  aider: msg("Run Aider's terminal pair-programming agent."),
  grok: msg("Run xAI's Grok agent in any tab."),
  browser: msg("Agent-driven Chromium tab you can watch and steer live."),
  analytics: msg("Token totals, trends, and tab counts across your workspace."),
  "chat-preprocessor": msg("Send-time prompt presets that enrich messages before dispatch."),
  transcriber: msg("Dictate into the composer and transcribe voice notes on this machine."),
  bitwarden: msg("Use your Bitwarden vault as Domios's default secret store."),
  git: msg("Live branch status, diffs, and worktree checks."),
  lark: msg("Voice input and local dictation trigger for agent tabs."),
  pebble: msg("Connect Pebble tasks and updates directly to your teams."),
  telegram: msg("Route Domios notifications and replies through Telegram."),
  "telegram-client": msg("Route Domios notifications and replies through Telegram."),
  linear: msg("Sync team issues and PR links directly into plans."),
};

const PLUGIN_SUMMARY_OVERRIDES: Readonly<Record<string, string>> = {
  transcriber: msg("Dictate into the composer and transcribe voice notes on this machine."),
};

const TEMPLATE_SUMMARY_OVERRIDES: Readonly<Record<string, string>> = {
  default: msg("Orchestrator and Planner, with built-in workers ready on demand."),
  "default team": msg("Orchestrator and Planner, with built-in workers ready on demand."),
  "design-studio": msg("Designs a screen, flow, or launch asset set on your own design system."),
  "design studio": msg("Designs a screen, flow, or launch asset set on your own design system."),
  "marketing-studio": msg("Launches and grows a developer product with positioning and a dated plan."),
  "marketing studio": msg("Launches and grows a developer product with positioning and a dated plan."),
  "video-studio": msg("Builds an HTML product video frame by frame from the real app."),
  "video studio": msg("Builds an HTML product video frame by frame from the real app."),
};

export const MONOCHROME_BRAND_PLUGIN_IDS = new Set([
  "grok",
  "cursor",
  "opencode",
  "codex",
]);

export function isMonochromePluginMark(id: string | null | undefined): boolean {
  if (!id) return false;
  return MONOCHROME_BRAND_PLUGIN_IDS.has(id.trim().toLowerCase());
}

const PLUGIN_BRAND_ACCENTS: Readonly<Record<string, string>> = {
  claude: "#d97757",
  browser: "#38bdf8",
  git: "#f97316",
  transcriber: "#a78bfa",
  bitwarden: "#3b82f6",
  analytics: "#34d399",
  lark: "#f59e0b",
  pebble: "#f472b6",
  telegram: "#38bdf8",
  "telegram-client": "#38bdf8",
  linear: "#818cf8",
  aider: "#22c55e",
  "chat-preprocessor": "#a78bfa",
  acp: "#94a3b8",
};

const APP_ICON_ACCENTS: Readonly<Record<string, string>> = {
  gamepad: "#f472b6",
  film: "#f472b6",
  music: "#f472b6",
  video: "#f472b6",
  headphones: "#f472b6",
  palette: "#f472b6",
  chart: "#34d399",
  database: "#34d399",
  cpu: "#34d399",
  layers: "#34d399",
  git: "#f97316",
  code: "#f97316",
  terminal: "#f97316",
  wrench: "#f97316",
  sliders: "#f97316",
  globe: "#38bdf8",
  compass: "#38bdf8",
  radio: "#38bdf8",
  rocket: "#38bdf8",
  zap: "#f59e0b",
  bot: "#a78bfa",
  sparkles: "#a78bfa",
  users: "#60a5fa",
  shield: "#60a5fa",
  canvas: "#818cf8",
  layout: "#818cf8",
  monitor: "#818cf8",
  box: "#818cf8",
  folder: "#818cf8",
};

export function pluginBrandAccent(entry: Pick<CatalogEntry, "id" | "iconColor">): string | null {
  if (isMonochromePluginMark(entry.id)) return null;
  const explicit = entry.iconColor?.trim();
  if (explicit && explicit !== "currentColor") return explicit;
  return PLUGIN_BRAND_ACCENTS[entry.id.toLowerCase()] ?? null;
}

export function appIconAccent(icon: string | null | undefined): string | null {
  if (!icon) return null;
  return APP_ICON_ACCENTS[icon.trim().toLowerCase()] ?? null;
}

const JARGON_PATTERN = /whisper\.cpp|ggml-[^\s,.;)]*\.bin|\bparakeet\b|`\s*(?:domios|codeterm)\s+[^`]+`/i;
const ABBREVIATION_END = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|dr|mr|mrs|ms|st|sr|jr|no|fig|approx|incl|excl)\.$/i;

/**
 * Split prose into sentences without breaking dotted identifiers (Three.js, v1.2.3, URLs),
 * known abbreviations (e.g., i.e., etc., vs.), or text inside open parentheses.
 */
export function splitSentences(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth -= 1;
      continue;
    }
    if (parenDepth > 0) continue;
    if (ch !== "." && ch !== "!" && ch !== "?") continue;

    // Require whitespace + uppercase/opening-quote/digit start, or end-of-string.
    const next = trimmed[i + 1];
    if (next !== undefined && !/\s/.test(next)) continue;

    // Look ahead past whitespace for the start of the next sentence.
    let lookahead = i + 1;
    while (lookahead < trimmed.length && /\s/.test(trimmed[lookahead])) lookahead += 1;
    const isEnd = lookahead >= trimmed.length;
    if (!isEnd) {
      const nextChar = trimmed[lookahead];
      // Sentence end only when followed by an uppercase letter (or opening quote before uppercase).
      if (!/[A-ZА-ЯЁ"'(]/.test(nextChar)) continue;
      const prefix = trimmed.slice(start, i + 1);
      if (ch === "." && ABBREVIATION_END.test(prefix)) continue;
    }

    const sentence = trimmed.slice(start, i + 1).trim();
    if (sentence) parts.push(sentence);
    start = lookahead;
    i = lookahead - 1;
  }

  if (start < trimmed.length) {
    const tail = trimmed.slice(start).trim();
    if (tail) parts.push(tail);
  }
  return parts;
}

export function sanitizeStoreCopy(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const text = trimmed
    .replace(/\bCodeTerm\b/g, "Domios")
    .replace(/\bcodeterm(?=\s)/g, "domios")
    .replace(/\s*See\s+`?(?:domios|codeterm)\s+docs\b[^.!?\n]*[.!?]?/gi, "")
    .replace(/\s*Run\s+`?(?:domios|codeterm)\s+plugin\b[^.!?\n]*[.!?]?/gi, "")
    .replace(/`(?:domios|codeterm)\s+[^`]+`/gi, "")
    .replace(/\s*\([^)]*(?:whisper\.cpp|ggml-|parakeet)[^)]*\)/gi, "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!JARGON_PATTERN.test(text)) {
    return text;
  }

  const sentences = splitSentences(text);
  const cleaned = sentences
    .filter((sentence) => !JARGON_PATTERN.test(sentence))
    .join(" ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (cleaned) return cleaned;
  return text
    .replace(/whisper\.cpp/gi, "local transcription")
    .replace(/ggml-[^\s,.;)]*\.bin/gi, "model file")
    .replace(/\bParakeet\b/gi, "speech engine")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function summarizeStoreText(raw: string | null | undefined, maxLength = MAX_SUMMARY_LENGTH): string {
  const sanitized = sanitizeStoreCopy(raw);
  if (!sanitized) return "";
  if (sanitized.length <= maxLength) return sanitized;
  const sentences = splitSentences(sanitized);
  if (sentences.length > 0 && sentences[0].length <= maxLength) {
    return sentences[0];
  }
  const first = sentences[0] ?? sanitized;
  // Cut cleanly at a clause boundary outside parentheses, never mid-word.
  let parenDepth = 0;
  let lastClause = -1;
  let lastSpace = -1;
  for (let i = 0; i < Math.min(first.length, maxLength); i++) {
    const ch = first[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    if (parenDepth === 0) {
      if (i >= 35 && (ch === "," || ch === ";" || ch === "—" || ch === ":")) {
        lastClause = i;
      }
      if (ch === " ") {
        lastSpace = i;
      }
    }
  }
  const cutIndex = lastClause >= 35 ? lastClause : lastSpace >= 20 ? lastSpace : maxLength;
  const cut = first.slice(0, cutIndex).replace(/[,;—:\s]+$/, "").trim();
  if (!cut) return sanitized.slice(0, maxLength).trim();
  return /[.!?]$/.test(cut) ? cut : `${cut}.`;
}

function capabilitySummaryFallback(entry: CatalogEntry): string {
  const caps = entry.capabilities ?? {};
  if (caps.agent_provider) return t("Run this AI agent harness inside Domios tabs.");
  if (caps.secret_backend) return t("Connect an external secret vault to Domios.");
  if (caps.transcriber) return t("Transcribe voice notes and live dictation.");
  if (caps.local_recording_trigger) return t("Trigger local microphone recording for agent tabs.");
  if (caps.chat_preprocessor) return t("Transform and enrich outgoing chat messages.");
  if (caps.chat_backend) return t("Drive a dedicated chat tab inside Domios.");
  if (caps.glance_view) return t("Add a quick-glance status panel in Domios.");
  if (caps.view) return t("Add an interactive tool panel inside Domios.");
  return t("Extend Domios with additional capabilities.");
}

const MAX_SUMMARY_LENGTH = 90;

export function pluginDescription(entry: CatalogEntry): string {
  const idKey = entry.id.toLowerCase();
  if (PLUGIN_SUMMARY_OVERRIDES[idKey]) {
    return t(PLUGIN_SUMMARY_OVERRIDES[idKey]);
  }
  const known = PLUGIN_SUMMARY_FALLBACKS[idKey] ? t(PLUGIN_SUMMARY_FALLBACKS[idKey]) : undefined;
  const raw = entry.pitch?.trim() || entry.description?.trim() || "";
  if (!raw) {
    return known ?? capabilitySummaryFallback(entry);
  }
  const sanitized = sanitizeStoreCopy(raw);
  if (!sanitized) {
    return known ?? capabilitySummaryFallback(entry);
  }
  if (sanitized.length <= MAX_SUMMARY_LENGTH) {
    return sanitized;
  }
  const firstSentence = splitSentences(sanitized)[0] ?? sanitized;
  if (firstSentence.length <= MAX_SUMMARY_LENGTH) {
    return firstSentence;
  }
  if (known) return known;
  return summarizeStoreText(sanitized, MAX_SUMMARY_LENGTH);
}

export function templateSummaryText(template: Pick<TemplateSummary, "name" | "description">, displayTitle?: string): string {
  const byName = TEMPLATE_SUMMARY_OVERRIDES[template.name.trim().toLowerCase()];
  if (byName) return t(byName);
  if (displayTitle) {
    const byTitle = TEMPLATE_SUMMARY_OVERRIDES[displayTitle.trim().toLowerCase()];
    if (byTitle) return t(byTitle);
  }
  return summarizeStoreText(template.description, MAX_SUMMARY_LENGTH);
}

export function pluginOverviewDescription(entry: CatalogEntry): string {
  const idKey = entry.id.toLowerCase();
  if (PLUGIN_SUMMARY_OVERRIDES[idKey]) {
    return t(PLUGIN_SUMMARY_OVERRIDES[idKey]);
  }
  const raw = entry.description?.trim() || entry.pitch?.trim() || "";
  const sanitized = sanitizeStoreCopy(raw);
  if (sanitized) return sanitized;
  const fallback = PLUGIN_SUMMARY_FALLBACKS[idKey];
  return fallback ? t(fallback) : capabilitySummaryFallback(entry);
}

export function selectFeaturedPlugins(
  entries: readonly CatalogEntry[],
  limit = 3,
  excludeIds?: ReadonlySet<string>,
): CatalogEntry[] {
  const uninstalled = entries.filter(
    (entry) => !entry.installed && entry.inMarketplace && !excludeIds?.has(entry.id),
  );
  const sorted = [...uninstalled].sort((a, b) => {
    const aOfficial = isOfficialPlugin(a) ? 0 : 1;
    const bOfficial = isOfficialPlugin(b) ? 0 : 1;
    if (aOfficial !== bOfficial) return aOfficial - bOfficial;
    return a.displayName.localeCompare(b.displayName);
  });
  return sorted.slice(0, limit);
}

export interface PluginGroup {
  key: string;
  label: string;
  entries: CatalogEntry[];
}

export interface PluginAllPartition {
  needsAttention: CatalogEntry[];
  featured: CatalogEntry[];
  agents: CatalogEntry[];
  capabilityGroups: PluginGroup[];
  system: CatalogEntry[];
}

const SYSTEM_INFRA_IDS = new Set(["acp"]);
const BROWSING_IDS = new Set(["browser", "playwright", "testing"]);
const VOICE_IDS = new Set(["transcriber", "lark", "dictation", "whisper", "voice"]);
const INSIGHTS_IDS = new Set(["analytics", "git", "telemetry", "usage"]);
const CHAT_IDS = new Set(["chat-preprocessor"]);

export function isSystemInfraPlugin(entry: CatalogEntry): boolean {
  const id = entry.id.toLowerCase();
  if (SYSTEM_INFRA_IDS.has(id)) return true;
  if (entry.system && !entry.capabilities?.agent_provider && !BROWSING_IDS.has(id) && !INSIGHTS_IDS.has(id) && !VOICE_IDS.has(id) && !CHAT_IDS.has(id)) {
    return true;
  }
  return false;
}

export function isAgentHarnessPlugin(entry: CatalogEntry): boolean {
  if (isSystemInfraPlugin(entry)) return false;
  return entry.capabilities?.agent_provider === true;
}

type CapabilityCategoryKey = "browsing" | "voice" | "integrations" | "insights" | "chat";

const CAPABILITY_GROUP_ORDER: ReadonlyArray<{ key: CapabilityCategoryKey; label: string }> = [
  { key: "browsing", label: msg("Browsing and testing") },
  { key: "voice", label: msg("Voice") },
  { key: "integrations", label: msg("Integrations") },
  { key: "insights", label: msg("Insights") },
  { key: "chat", label: msg("Chat") },
];

export function pluginCapabilityCategory(entry: CatalogEntry): CapabilityCategoryKey {
  const id = entry.id.toLowerCase();
  const caps = entry.capabilities ?? {};
  if (BROWSING_IDS.has(id) || /browser|playwright|test/i.test(id)) return "browsing";
  if (VOICE_IDS.has(id) || caps.transcriber || caps.local_recording_trigger || /voice|dictat|whisper|transcrib/i.test(id)) {
    return "voice";
  }
  if (INSIGHTS_IDS.has(id) || /analytic|telemetry|usage/i.test(id)) return "insights";
  if (CHAT_IDS.has(id) || caps.chat_preprocessor || caps.chat_backend) return "chat";
  return "integrations";
}

export function groupPluginsByCapability(
  entries: readonly CatalogEntry[],
  excludeIds?: ReadonlySet<string>,
): PluginGroup[] {
  const buckets = new Map<CapabilityCategoryKey, CatalogEntry[]>();
  for (const entry of entries) {
    if (excludeIds?.has(entry.id)) continue;
    const key = pluginCapabilityCategory(entry);
    const list = buckets.get(key) ?? [];
    list.push(entry);
    buckets.set(key, list);
  }
  const result: PluginGroup[] = [];
  for (const def of CAPABILITY_GROUP_ORDER) {
    const list = buckets.get(def.key);
    if (list && list.length > 0) {
      result.push({ key: def.key, label: t(def.label), entries: list });
    }
  }
  return result;
}

export function partitionPluginsForAll(
  entries: readonly CatalogEntry[],
  options: {
    hasUpdate: (entry: CatalogEntry) => boolean;
    needsSetup: (entry: CatalogEntry) => boolean;
  },
): PluginAllPartition {
  const needsAttention: CatalogEntry[] = [];
  const attentionIds = new Set<string>();
  const agents: CatalogEntry[] = [];
  const agentIds = new Set<string>();
  const system: CatalogEntry[] = [];
  const systemIds = new Set<string>();

  for (const entry of entries) {
    const loadFailure = Boolean(entry.loadError && !entry.loadError.keptPrevious);
    const updatable = entry.installed && options.hasUpdate(entry);
    const setupNeeded = entry.installed && options.needsSetup(entry);
    if (updatable || setupNeeded || loadFailure || entry.fallback) {
      needsAttention.push(entry);
      attentionIds.add(entry.id);
    }
    if (isSystemInfraPlugin(entry)) {
      system.push(entry);
      systemIds.add(entry.id);
    } else if (isAgentHarnessPlugin(entry)) {
      agents.push(entry);
      agentIds.add(entry.id);
    }
  }

  const featuredExclude = new Set<string>([...attentionIds, ...systemIds]);
  const featured = selectFeaturedPlugins(entries, 3, featuredExclude);
  const featuredIds = new Set(featured.map((entry) => entry.id));

  // Each plugin shows once: Needs attention wins over Featured, which wins over the Agents strip.
  const visibleAgents = agents.filter((entry) => !featuredIds.has(entry.id) && !attentionIds.has(entry.id));

  const groupExclude = new Set<string>([
    ...attentionIds,
    ...featuredIds,
    ...agentIds,
    ...systemIds,
  ]);
  const capabilityGroups = groupPluginsByCapability(entries, groupExclude);

  return {
    needsAttention,
    featured,
    agents: visibleAgents,
    capabilityGroups,
    system,
  };
}

export function groupPlugins(entries: readonly CatalogEntry[], excludeIds?: ReadonlySet<string>): PluginGroup[] {
  return groupPluginsByCapability(entries, excludeIds);
}

export function filterChannels(channels: readonly ChannelRecord[], query: string): ChannelRecord[] {
  const q = query.trim().toLowerCase();
  const rank = (channel: ChannelRecord) => {
    if (channel.name === CORE_CHANNEL) return "0";
    if (channel.name === PLUGINS_CHANNEL) return "1";
    if (channel.system) return `2:${channel.name}`;
    return `3:${channel.name}`;
  };
  return [...channels]
    .filter((channel) => !q || `${channel.name} ${channel.url} ${channel.kind}`.toLowerCase().includes(q))
    .sort((a, b) => rank(a).localeCompare(rank(b)));
}

export type AppOwnerKind = "general" | "team" | "agent";

export interface StoreAppWireExtra {
  owner_kind?: string | null;
  scope?: string | AppScope | null;
  team_id?: string | null;
  owner_team_id?: string | null;
  owner_tab_id?: string | null;
  owner_name?: string | null;
  bundled_by_team?: string | null;
  bundled_by_team_name?: string | null;
  bundled_by_plugin?: string | null;
  bundled_by_plugin_name?: string | null;
  channel_version?: string | null;
  core?: boolean;
  audience?: CoreAppAudience | null;
  agent_type?: string | null;
}

export type StoreActiveApp = Omit<ActiveAppInstance, "scope"> & StoreAppWireExtra;
export type StoreSavedApp = Omit<SavedWorkspaceApp, "scope"> & StoreAppWireExtra;

export interface StoreAppsListResponse {
  active: StoreActiveApp[];
  saved: StoreSavedApp[];
  available?: AvailableChannelApp[];
  channel_status?: AppChannelCatalogStatus | null;
}

export interface StoreAppInstance {
  appId: string;
  workspaceId: string;
  ownerKind: AppOwnerKind;
  ownerId: string;
  ownerName: string;
  teamId: string | null;
  ownerTabId: string | null;
  agentType: string | null;
  createdAt: number;
  raw: StoreActiveApp;
}

export interface StoreAppItem {
  id: string;
  key: string;
  title: string;
  description: string;
  icon: string | null;
  workspaceId: string;
  slug: string | null;
  status: "running" | "stopped" | null;
  ownerKind: AppOwnerKind;
  ownerId: string;
  ownerName: string;
  ownerKinds: AppOwnerKind[];
  teamId: string | null;
  ownerTabId: string | null;
  agentType: string | null;
  bundledByTeam: string | null;
  bundledByTeamName: string | null;
  bundledByPlugin: string | null;
  bundledByPluginName: string | null;
  core: boolean;
  openHandles: string[];
  source: WorkspaceAppSource;
  protocolVersion: number;
  createdAt: number;
  instances: StoreAppInstance[];
  activeInstance: StoreActiveApp | null;
  savedApp: StoreSavedApp | null;
}

export interface StoreAppGroup {
  key: string;
  kind: AppOwnerKind;
  title: string;
  countLabel: string;
  teamId: string | null;
  workspaceId: string | null;
  agentType: string | null;
  items: StoreAppItem[];
}

export interface MuxContextSnapshot {
  workspaces: readonly Workspace[];
  teams: readonly Team[];
  tabs: Readonly<Record<string, Tab>>;
  activeWorkspaceId: string | null;
}

function scopeKindAndIds(scope: string | AppScope | null | undefined): {
  kind: string;
  teamId: string | null;
  tabId: string | null;
} {
  if (!scope) return { kind: "", teamId: null, tabId: null };
  if (typeof scope === "string") return { kind: scope.trim().toLowerCase(), teamId: null, tabId: null };
  if (scope.kind === "team") return { kind: "team", teamId: scope.team_id, tabId: null };
  if (scope.kind === "tab") return { kind: "agent", teamId: null, tabId: scope.tab_id };
  return { kind: "general", teamId: null, tabId: null };
}

function resolveAppOwner(
  record: StoreAppWireExtra & {
    workspace_id: string;
    controller_tab_id?: string | null;
    controller_tab_title?: string | null;
  },
  mux: MuxContextSnapshot,
): {
  ownerKind: AppOwnerKind;
  ownerId: string;
  ownerName: string;
  teamId: string | null;
  ownerTabId: string | null;
  agentType: string | null;
  bundledByTeamName: string | null;
} {
  const teamsById = new Map(mux.teams.map((team) => [team.id, team]));
  const workspacesById = new Map(mux.workspaces.map((ws) => [ws.id, ws]));
  const generalWorkspace = mux.workspaces.find((ws) => ws.protected) ?? null;

  const parsedScope = scopeKindAndIds(record.scope);
  const rawKind = (record.owner_kind ?? parsedScope.kind ?? "").trim().toLowerCase();
  const explicitTeamId = record.team_id ?? record.owner_team_id ?? parsedScope.teamId ?? null;
  const bundledTeamId = record.bundled_by_team ?? null;
  const bundledTeam = bundledTeamId ? teamsById.get(bundledTeamId) : null;
  const bundledByTeamName = record.bundled_by_team_name?.trim() || bundledTeam?.name?.trim() || bundledTeamId;

  const explicitTabId = record.owner_tab_id ?? parsedScope.tabId ?? record.controller_tab_id ?? null;
  const ownerTab = explicitTabId ? mux.tabs[explicitTabId] : undefined;

  if (rawKind === "team" || explicitTeamId || (!rawKind && bundledTeamId)) {
    const teamId = explicitTeamId ?? bundledTeamId ?? record.workspace_id;
    const team = teamsById.get(teamId);
    const workspace = workspacesById.get(record.workspace_id);
    const ownerName = record.owner_name?.trim() || team?.name?.trim() || bundledByTeamName || workspace?.name?.trim() || teamId;
    return {
      ownerKind: "team",
      ownerId: `team:${teamId}`,
      ownerName,
      teamId,
      ownerTabId: null,
      agentType: null,
      bundledByTeamName,
    };
  }

  if (rawKind === "agent" || rawKind === "tab" || explicitTabId) {
    const tabId = explicitTabId ?? "agent";
    const ownerName = record.owner_name?.trim() || ownerTab?.title?.trim() || record.controller_tab_title?.trim() || tabId;
    return {
      ownerKind: "agent",
      ownerId: `agent:${tabId}`,
      ownerName,
      teamId: null,
      ownerTabId: explicitTabId,
      agentType: record.agent_type ?? ownerTab?.agent_type ?? null,
      bundledByTeamName,
    };
  }

  if (
    rawKind === "general" ||
    record.workspace_id === "general" ||
    (generalWorkspace && record.workspace_id === generalWorkspace.id)
  ) {
    return {
      ownerKind: "general",
      ownerId: "general",
      ownerName: t("General", undefined, "workspace"),
      teamId: null,
      ownerTabId: null,
      agentType: null,
      bundledByTeamName,
    };
  }

  const workspaceTeams = mux.teams.filter((team) => team.workspace_id === record.workspace_id);
  if (workspaceTeams.length === 1) {
    const team = workspaceTeams[0];
    return {
      ownerKind: "team",
      ownerId: `team:${team.id}`,
      ownerName: record.owner_name?.trim() || team.name?.trim() || workspacesById.get(record.workspace_id)?.name?.trim() || team.id,
      teamId: team.id,
      ownerTabId: null,
      agentType: null,
      bundledByTeamName,
    };
  }

  return {
    ownerKind: "general",
    ownerId: "general",
    ownerName: t("General", undefined, "workspace"),
    teamId: null,
    ownerTabId: null,
    agentType: null,
    bundledByTeamName,
  };
}

function toStoreAppInstance(instance: StoreActiveApp, mux: MuxContextSnapshot): StoreAppInstance {
  const owner = resolveAppOwner(instance, mux);
  return {
    appId: instance.app_id,
    workspaceId: instance.workspace_id,
    ownerKind: owner.ownerKind,
    ownerId: owner.ownerId,
    ownerName: owner.ownerName,
    teamId: owner.teamId,
    ownerTabId: owner.ownerTabId,
    agentType: owner.agentType,
    createdAt: instance.created_at ?? 0,
    raw: instance,
  };
}

function collectOwnerKinds(
  primary: AppOwnerKind,
  instances: readonly StoreAppInstance[],
  savedApp: StoreSavedApp | null,
): AppOwnerKind[] {
  const kinds = new Set<AppOwnerKind>();
  for (const inst of instances) kinds.add(inst.ownerKind);
  if (savedApp) {
    if (savedApp.bundled_by_team) kinds.add("team");
    if (Array.isArray(savedApp.installed_scopes)) {
      for (const scope of savedApp.installed_scopes) {
        if (scope.kind === "general") kinds.add("general");
        else if (scope.kind === "team") kinds.add("team");
        else if (scope.kind === "tab") kinds.add("agent");
      }
    } else {
      kinds.add(primary);
      if (savedApp.bundled_by_plugin || savedApp.core) kinds.add("general");
    }
  } else {
    kinds.add(primary);
  }
  return [...kinds];
}

export function buildStoreAppItems(
  response: StoreAppsListResponse,
  mux: MuxContextSnapshot,
): StoreAppItem[] {
  const active = Array.isArray(response.active) ? response.active : [];
  const saved = Array.isArray(response.saved) ? response.saved : [];
  const items: StoreAppItem[] = [];
  const matchedActiveIds = new Set<string>();
  const seenSlugs = new Set<string>();

  for (const savedApp of saved) {
    if (savedApp.slug && seenSlugs.has(savedApp.slug)) continue;
    if (savedApp.slug) seenSlugs.add(savedApp.slug);

    const matchingActive = active
      .filter((instance) => Boolean(savedApp.slug) && instance.slug === savedApp.slug)
      .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
    for (const inst of matchingActive) matchedActiveIds.add(inst.app_id);

    const instances = matchingActive.map((inst) => toStoreAppInstance(inst, mux));
    const latest = matchingActive[0] ?? null;

    const savedWorkspaceId = savedApp.workspace_id ?? latest?.workspace_id ?? "";
    const mergedWire: StoreAppWireExtra & {
      workspace_id: string;
      controller_tab_id?: string | null;
      controller_tab_title?: string | null;
    } = {
      workspace_id: savedWorkspaceId,
      owner_kind: savedApp.owner_kind ?? latest?.owner_kind,
      scope: savedApp.scope ?? latest?.scope,
      team_id: savedApp.team_id ?? latest?.team_id,
      owner_team_id: savedApp.owner_team_id ?? latest?.owner_team_id,
      owner_tab_id: savedApp.owner_tab_id ?? latest?.owner_tab_id,
      owner_name: savedApp.owner_name ?? latest?.owner_name,
      bundled_by_team: savedApp.bundled_by_team ?? latest?.bundled_by_team,
      bundled_by_team_name: savedApp.bundled_by_team_name ?? latest?.bundled_by_team_name,
      bundled_by_plugin: savedApp.bundled_by_plugin ?? latest?.bundled_by_plugin,
      bundled_by_plugin_name: savedApp.bundled_by_plugin_name ?? latest?.bundled_by_plugin_name,
      agent_type: savedApp.agent_type ?? latest?.agent_type,
      controller_tab_id: latest?.controller_tab_id,
      controller_tab_title: latest?.controller_tab_title,
    };
    const owner = resolveAppOwner(mergedWire, mux);
    const bundledByPlugin = mergedWire.bundled_by_plugin?.trim() || null;
    const bundledByPluginName = mergedWire.bundled_by_plugin_name?.trim() || bundledByPlugin;
    const source = latest?.source ?? savedApp.source;
    const core = Boolean(savedApp.core || latest?.core || source?.kind === "core");
    items.push({
      id: savedApp.id || savedApp.slug || `${savedWorkspaceId}:${savedApp.title}`,
      key: savedApp.slug ? `saved:${savedApp.slug}` : `saved:${savedApp.id}`,
      title: latest?.title || savedApp.title,
      description: sanitizeStoreCopy(latest?.description?.trim() || savedApp.description?.trim()) || t("Saved workspace app."),
      icon: latest?.icon ?? savedApp.icon ?? null,
      workspaceId: savedWorkspaceId,
      slug: savedApp.slug,
      status: instances.length > 0 ? "running" : null,
      ownerKind: owner.ownerKind,
      ownerId: owner.ownerId,
      ownerName: owner.ownerName,
      ownerKinds: collectOwnerKinds(owner.ownerKind, instances, savedApp),
      teamId: owner.teamId,
      ownerTabId: owner.ownerTabId,
      agentType: owner.agentType,
      bundledByTeam: mergedWire.bundled_by_team ?? null,
      bundledByTeamName: owner.bundledByTeamName,
      bundledByPlugin,
      bundledByPluginName,
      core,
      openHandles: latest?.open_handles ?? savedApp.open_handles ?? [],
      source,
      protocolVersion: savedApp.protocol_version ?? 1,
      createdAt: latest?.created_at ?? savedApp.updated_at ?? savedApp.created_at ?? 0,
      instances,
      activeInstance: latest,
      savedApp,
    });
  }

  const ephemeralByKey = new Map<string, StoreActiveApp[]>();
  for (const instance of active) {
    if (matchedActiveIds.has(instance.app_id)) continue;
    const key = instance.slug ? `ephemeral:${instance.slug}` : `active:${instance.app_id}`;
    const list = ephemeralByKey.get(key) ?? [];
    list.push(instance);
    ephemeralByKey.set(key, list);
  }

  for (const [key, group] of ephemeralByKey.entries()) {
    const sorted = [...group].sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
    const latest = sorted[0];
    const instances = sorted.map((inst) => toStoreAppInstance(inst, mux));
    const owner = resolveAppOwner(latest, mux);
    items.push({
      id: latest.app_id,
      key,
      title: latest.title,
      description: sanitizeStoreCopy(latest.description?.trim()) || t("Running workspace app."),
      icon: latest.icon ?? null,
      workspaceId: latest.workspace_id,
      slug: latest.slug ?? null,
      status: "running",
      ownerKind: owner.ownerKind,
      ownerId: owner.ownerId,
      ownerName: owner.ownerName,
      ownerKinds: collectOwnerKinds(owner.ownerKind, instances, null),
      teamId: owner.teamId,
      ownerTabId: owner.ownerTabId,
      agentType: owner.agentType,
      bundledByTeam: latest.bundled_by_team ?? null,
      bundledByTeamName: owner.bundledByTeamName,
      bundledByPlugin: latest.bundled_by_plugin?.trim() || null,
      bundledByPluginName: latest.bundled_by_plugin_name?.trim() || latest.bundled_by_plugin?.trim() || null,
      core: Boolean(latest.core || latest.source?.kind === "core"),
      openHandles: latest.open_handles ?? [],
      source: latest.source,
      protocolVersion: 1,
      createdAt: latest.created_at ?? 0,
      instances,
      activeInstance: latest,
      savedApp: null,
    });
  }

  return items.sort((a, b) => a.title.localeCompare(b.title));
}

function matchesAppQuery(item: StoreAppItem, q: string): boolean {
  if (!q) return true;
  const instanceOwners = item.instances.map((inst) => inst.ownerName).join(" ");
  return [
    item.title,
    item.description,
    item.ownerName,
    item.bundledByTeamName ?? "",
    item.bundledByPluginName ?? "",
    item.bundledByPlugin ?? "",
    item.core ? "core" : "",
    instanceOwners,
    item.slug ?? "",
  ]
    .join(" ")
    .toLowerCase()
    .includes(q);
}

export function filterFlatStoreApps(
  items: readonly StoreAppItem[],
  filter: AppsFilter,
  query: string,
): StoreAppItem[] {
  const q = query.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (filter === "running" && item.status !== "running" && item.status !== "stopped") return false;
    if (filter === "general" && !item.ownerKinds.includes("general")) return false;
    if (filter === "teams" && !item.ownerKinds.includes("team")) return false;
    if (filter === "agents" && !item.ownerKinds.includes("agent")) return false;
    return matchesAppQuery(item, q);
  });
  if (filter === "running") {
    return [...filtered].sort((a, b) => {
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return a.title.localeCompare(b.title);
    });
  }
  return filtered;
}

export function formatInstanceStartTime(createdAt: number): string {
  if (!createdAt || !Number.isFinite(createdAt)) return "";
  const ms = createdAt < 1e12 ? createdAt * 1000 : createdAt;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return t("started {time}", { time: `${hh}:${mm}` });
}

export function disambiguateInstanceOwnerNames(
  instances: readonly Pick<StoreAppInstance, "ownerName">[],
): string[] {
  const seen = new Map<string, number>();
  return instances.map((inst) => {
    const count = (seen.get(inst.ownerName) ?? 0) + 1;
    seen.set(inst.ownerName, count);
    return count === 1 ? inst.ownerName : `${inst.ownerName} · ${count}`;
  });
}

export function formatTeamRoleLabel(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  return trimmed
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .split(" ")
    .map((word) => (word.length > 0 ? word[0].toUpperCase() + word.slice(1) : ""))
    .join(" ");
}

export function filterAndGroupStoreApps(
  items: readonly StoreAppItem[],
  filter: AppsFilter,
  query: string,
): StoreAppGroup[] {
  const filtered = filterFlatStoreApps(items, filter, query);
  const groups = new Map<string, StoreAppGroup>();
  for (const item of filtered) {
    const existing = groups.get(item.ownerId);
    if (existing) {
      existing.items.push(item);
    } else {
      groups.set(item.ownerId, {
        key: item.ownerId,
        kind: item.ownerKind,
        title: item.ownerName,
        countLabel: "",
        teamId: item.teamId,
        workspaceId: item.workspaceId,
        agentType: item.agentType,
        items: [item],
      });
    }
  }

  const kindOrder: Record<AppOwnerKind, number> = { general: 0, team: 1, agent: 2 };
  return [...groups.values()]
    .map((group) => ({
      ...group,
      countLabel: tp("{count} app", "{count} apps", group.items.length, { count: group.items.length }),
    }))
    .sort((a, b) => {
      if (kindOrder[a.kind] !== kindOrder[b.kind]) return kindOrder[a.kind] - kindOrder[b.kind];
      return a.title.localeCompare(b.title);
    });
}

export interface LiveTeamMember {
  tabId: string;
  title: string;
  role: string;
  agentType: string | null;
}

export interface LiveTeamAppRef {
  id: string;
  title: string;
  icon: string | null;
  running: boolean;
}

export interface LiveTeamCardModel {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  status: "running" | "idle";
  description: string;
  meta: string;
  members: LiveTeamMember[];
  memberTitles: string[];
  apps: LiveTeamAppRef[];
  appCount: number;
  anchorTabId: string | null;
}

export function buildLiveTeamModels(
  mux: MuxContextSnapshot,
  appsByTeam: ReadonlyMap<string, readonly LiveTeamAppRef[]>,
  planGoalByTeam?: ReadonlyMap<string, string>,
): LiveTeamCardModel[] {
  const workspacesById = new Map(mux.workspaces.map((ws) => [ws.id, ws]));
  // A record left behind after its last member closed, owning no app, is not a Team anyone can open.
  return mux.teams.filter((team) => (appsByTeam.get(team.id)?.length ?? 0) > 0
    || Object.values(mux.tabs).some((tab) => tab.team_id === team.id)).map((team) => {
    const teamTabs = Object.values(mux.tabs).filter((tab) => tab.team_id === team.id);
    const running =
      teamTabs.some((tab) => tab.agent_state?.state === "working" || tab.agent_state?.state === "question") ||
      team.lifecycle === "active";

    const managers = teamTabs.filter((tab) => tab.role === "Manager");
    const workers = teamTabs.filter((tab) => tab.role != null && tab.role !== "Manager");
    const roleParts: string[] = [];
    for (const mgr of managers.slice(0, 3)) {
      const label = formatTeamRoleLabel(mgr.role_profile) || mgr.title.trim();
      if (label && !roleParts.includes(label)) roleParts.push(label);
    }
    if (workers.length > 0) {
      roleParts.push(tp("{count} worker", "{count} workers", workers.length, { count: workers.length }));
    }
    if (roleParts.length === 0) {
      roleParts.push(
        teamTabs.length > 0
          ? tp("{count} member", "{count} members", teamTabs.length, { count: teamTabs.length })
          : t("No active members"),
      );
    }

    const apps = [...(appsByTeam.get(team.id) ?? [])];
    const appCount = apps.length;
    const metaParts = [roleParts.join(", ")];
    if (appCount > 0) metaParts.push(tp("{count} app", "{count} apps", appCount, { count: appCount }));

    const workspace = workspacesById.get(team.workspace_id);
    const workspaceName = workspace?.name?.trim() || t("Workspace");
    const anchorTab = managers[0] ?? teamTabs[0] ?? null;
    const members: LiveTeamMember[] = teamTabs.map((tab) => ({
      tabId: tab.id,
      title: tab.title.trim() || tab.id,
      role: formatTeamRoleLabel(tab.role_profile || tab.role) || t("Agent"),
      agentType: tab.agent_type ?? null,
    }));

    const planGoal = planGoalByTeam?.get(team.id)?.trim() ?? "";

    return {
      id: team.id,
      name: team.name?.trim() || t("Team"),
      workspaceId: team.workspace_id,
      workspaceName,
      status: running ? "running" : "idle",
      description: planGoal ? summarizeStoreText(planGoal, MAX_SUMMARY_LENGTH) : "",
      meta: metaParts.join(" · "),
      members,
      memberTitles: members.map((member) => member.title),
      apps,
      appCount,
      anchorTabId: anchorTab?.id ?? null,
    };
  });
}

export function templateCardMeta(template: TemplateSummary): string {
  const parts: string[] = [];
  if (template.workers > 0) {
    parts.push(tp("{count} worker", "{count} workers", template.workers, { count: template.workers }));
  }
  if ((template.skills ?? 0) > 0) {
    const count = template.skills ?? 0;
    parts.push(tp("{count} skill", "{count} skills", count, { count }));
  }
  if (parts.length === 0) {
    parts.push(template.provenance === "builtin" ? t("Built-in template") : `v${template.version}`);
  }
  return parts.join(" · ");
}

export function monogramFor(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) return "?";
  const first = trimmed.match(/[A-Za-z0-9]/);
  return (first?.[0] ?? trimmed[0]).toUpperCase();
}
