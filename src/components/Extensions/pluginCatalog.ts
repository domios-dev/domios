import type { SensitivePermission } from "../../lib/pluginConsentModel";
// and the channel marketplace into one normalized list, then search/filter it.
import type {
  InstalledPlugin,
  MarketplaceRow,
  PluginCapabilities,
  PluginFallback,
  PluginSnapshot,
} from "./types";
import type { SettingField } from "../../lib/types";
import { msg, t } from "../../i18n";

const ACP_DESCRIPTION = msg("Agent Client Protocol v1 runtime with host-owned launch profiles. See domios docs ACP for profiles, setup, registry and authentication.");

const AIDER_DESCRIPTION = msg("Interactive aider-chat 0.86.2 adapter. Worker dispatch is disabled because autonomous shell execution is unsupported.");
const BITWARDEN_DESCRIPTION = msg("Use a Bitwarden vault as CodeTerm's secret store, via the `bw` CLI. Unlock from the plugin view, then `codeterm mem secret` reads/writes go to your vault.");

function displayDescription(value: string | null | undefined): string | null {
  const known = [ACP_DESCRIPTION, AIDER_DESCRIPTION, BITWARDEN_DESCRIPTION].find(description => description === value);
  return known ? t(known) : value ?? null;
}

export type CatalogFilter = "all" | "installed" | "marketplace" | "updates" | "channels";

export interface CatalogEntry {
  id: string;
  displayName: string;
  installed: boolean;
  /** Present in at least one registered channel. */
  inMarketplace: boolean;
  system: boolean;
  verified: boolean;
  removable: boolean;
  /** Loaded from the workspace source tree (dev), not a marketplace install. */
  dev: boolean;
  version?: string | null; // installed / local version
  remoteVersion?: string | null; // channel version
  channel?: string | null;
  drift?: string | null;
  compatible: boolean;
  blockedReason?: string | null;
  updateAvailable: boolean;
  /** Installed after daemon start, capability waiting on a reload to activate (§1.8). */
  pendingReload?: boolean | null;
  loadError?: { message: string; path: string; atMs: number; keptPrevious: boolean } | null;
  fallback?: PluginFallback | null;
  capabilities?: PluginCapabilities | null;
  sensitivePermissions?: SensitivePermission[] | null;
  grantedPermissions?: string[] | null;
  networkRequested?: boolean;
  declaredNetworkAllow?: string[] | null;
  networkAllow?: string[] | null;
  effectiveNetworkAllow?: string[] | null;
  settingsSchema?: SettingField[] | null;
  description?: string | null;
  pitch?: string | null;
  /** Opt-in agent-facing instructions. Absent means AI configuration is unsupported. */
  configHelp?: string | null;
  homepage?: string | null;
  readmeMarkdown?: string | null;
  iconSvg?: string | null;
  iconColor?: string | null;
  source?: InstalledPlugin["source"] | null;
}

export type PrimaryActionKind = "install" | "update" | "uninstall" | "none";

export interface PrimaryAction {
  kind: PrimaryActionKind;
  label: string;
  disabled: boolean;
  reason?: string;
}

function caps(c?: PluginCapabilities | null): Partial<PluginCapabilities> {
  return c ?? {};
}

function kindOf(entry: CatalogEntry): string {
  if (entry.system) return t("system");
  const c = caps(entry.capabilities);
  if (c.secret_backend) return t("secret backend");
  if (c.transcriber) return t("transcriber");
  if (c.agent_provider) return t("agent");
  return t("plugin");
}

/** Normalized one-line kind label for a catalog entry. */
export function catalogKindLabel(entry: CatalogEntry): string {
  return kindOf(entry);
}

/** Capability flags that are true, as a stable string list (for search/chips). */
export function capabilityKeys(c?: PluginCapabilities | null): string[] {
  const obj = caps(c);
  return Object.entries(obj)
    .filter(([, v]) => v === true)
    .map(([k]) => k);
}

function entryFromInstalled(p: InstalledPlugin): CatalogEntry {
  const sourceChannel = p.source?.kind === "channel" || p.source?.kind === "system_channel" ? p.source.channel : null;
  return {
    id: p.id,
    displayName: p.display_name || p.id,
    installed: true,
    inMarketplace: false,
    system: p.system === true,
    verified: p.verified === true,
    removable: p.removable !== false && p.system !== true,
    dev: p.dev === true,
    version: p.version ?? null,
    remoteVersion: p.update?.remote_version ?? null,
    channel: sourceChannel,
    drift: null,
    compatible: true,
    blockedReason: null,
    updateAvailable: p.dev !== true && p.update?.available === true,
    pendingReload: p.pending_reload ?? false,
    loadError: p.load_error
      ? { message: p.load_error.message, path: p.load_error.path, atMs: p.load_error.at_ms, keptPrevious: p.load_error.kept_previous === true }
      : null,
    fallback: p.fallback ?? null,
    capabilities: p.capabilities ?? null,
    sensitivePermissions: p.sensitive_permissions ?? null,
    grantedPermissions: p.granted_permissions ?? null,
    networkRequested: p.network_requested ?? false,
    declaredNetworkAllow: p.declared_network_allow ?? [],
    networkAllow: p.network_allow ?? [],
    effectiveNetworkAllow: p.effective_network_allow ?? [],
    settingsSchema: Array.isArray(p.settings_schema) ? p.settings_schema as SettingField[] : null,
    description: displayDescription(p.description),
    pitch: p.pitch ?? null,
    configHelp: p.config_help ?? null,
    homepage: p.homepage ?? null,
    readmeMarkdown: p.readme_markdown ?? null,
    iconSvg: p.icon_svg ?? null,
    iconColor: p.icon_color ?? null,
    source: p.source ?? null,
  };
}

/** Fold a marketplace row into an existing or fresh entry. */
function mergeMarketplace(base: CatalogEntry | undefined, m: MarketplaceRow): CatalogEntry {
  const installed = base?.installed ?? m.installed === true;
  const compatible = m.compatible !== false;
  const updateAvailable = base?.updateAvailable ?? false;
  const ownsChannel = !base || base.channel === m.channel;
  const entry: CatalogEntry = {
    id: m.id,
    displayName: base?.displayName || m.display_name || m.id,
    installed,
    inMarketplace: true,
    system: base?.system ?? false,
    verified: base?.verified ?? false,
    removable: base?.removable ?? false,
    dev: base?.dev ?? false,
    version: base?.version ?? m.local_version ?? null,
    remoteVersion: base?.remoteVersion ?? (ownsChannel ? m.remote_version ?? null : null),
    channel: base ? base.channel : m.channel ?? null,
    drift: ownsChannel ? m.drift ?? null : base?.drift ?? null,
    compatible: base ? base.compatible : compatible,
    blockedReason: base ? base.blockedReason : m.blocked_reason ?? null,
    updateAvailable,
    pendingReload: base?.pendingReload ?? false,
    loadError: base?.loadError ?? null,
    fallback: base?.fallback ?? null,
    // back to the channel manifest for not-yet-installed plugins.
    capabilities: base?.capabilities ?? m.capabilities ?? null,
    sensitivePermissions: base?.sensitivePermissions ?? m.sensitive_permissions ?? null,
    grantedPermissions: base?.grantedPermissions ?? m.granted_permissions ?? null,
    networkRequested: base?.networkRequested ?? m.network_requested ?? false,
    declaredNetworkAllow: base?.declaredNetworkAllow ?? m.declared_network_allow ?? [],
    networkAllow: base?.networkAllow ?? m.network_allow ?? [],
    effectiveNetworkAllow: base?.effectiveNetworkAllow ?? m.effective_network_allow ?? [],
    settingsSchema: base?.settingsSchema ?? null,
    description: displayDescription(base?.description ?? m.description),
    pitch: base?.pitch ?? m.pitch ?? null,
    configHelp: base?.configHelp ?? m.config_help ?? null,
    homepage: base?.homepage ?? m.homepage ?? null,
    readmeMarkdown: base?.readmeMarkdown ?? m.readme_markdown ?? null,
    iconSvg: base?.iconSvg ?? m.icon_svg ?? null,
    iconColor: base?.iconColor ?? m.icon_color ?? null,
    source: base?.source ?? null,
  };
  return entry;
}

/** Merge installed inventory + channel marketplace into one keyed catalog. */
export function buildCatalog(snapshot: PluginSnapshot): CatalogEntry[] {
  const byId = new Map<string, CatalogEntry>();
  for (const p of snapshot.plugins ?? []) {
    byId.set(p.id, entryFromInstalled(p));
  }
  for (const m of snapshot.marketplace ?? []) {
    byId.set(m.id, mergeMarketplace(byId.get(m.id), m));
  }
  return [...byId.values()];
}

/** Does this entry match a free-text query (id / name / channel / capability /
 * description)? Empty query matches everything. */
export function searchMatches(entry: CatalogEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    entry.id,
    entry.displayName,
    entry.channel ?? "",
    entry.description ?? "",
    catalogKindLabel(entry),
    ...capabilityKeys(entry.capabilities),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(q);
}

function matchesFilter(entry: CatalogEntry, filter: CatalogFilter): boolean {
  switch (filter) {
    case "installed":
      return entry.installed;
    case "marketplace":
      return entry.inMarketplace;
    case "updates":
      return entry.updateAvailable;
    case "channels":
      return false;
    default:
      return true;
  }
}

/** Filter + search, sorted by deterministic order (installed
 * first, then by display name) so the list is stable across refreshes. */
export function filterCatalog(
  entries: CatalogEntry[],
  query: string,
  filter: CatalogFilter,
): CatalogEntry[] {
  return entries
    .filter((e) => matchesFilter(e, filter) && searchMatches(e, query))
    .sort((a, b) => {
      if (a.installed !== b.installed) return a.installed ? -1 : 1;
      return a.displayName.localeCompare(b.displayName);
    });
}

/** Count of entries with an available update — drives the "Updates" filter badge. */
export function updateCount(entries: CatalogEntry[]): number {
  return entries.filter((e) => e.updateAvailable).length;
}

/** The one most-important action for an entry's detail tab. Uninstall is also
 * offered as a secondary action whenever `entry.removable` (see `canUninstall`). */
export function primaryAction(entry: CatalogEntry): PrimaryAction {
  if (!entry.installed) {
    if (!entry.compatible) {
      return {
        kind: "install",
        label: t("Install"),
        disabled: true,
        reason: entry.blockedReason ?? t("Incompatible with this Domios version"),
      };
    }
    return { kind: "install", label: t("Install"), disabled: false };
  }
  if (entry.updateAvailable) {
    if (!entry.compatible) {
      return {
        kind: "update",
        label: t("Update"),
        disabled: true,
        reason: entry.blockedReason ?? t("Incompatible with this Domios version"),
      };
    }
    return { kind: "update", label: t("Update"), disabled: false };
  }
  if (entry.dev) {
    return {
      kind: "none",
      label: t("Dev plugin"),
      disabled: true,
      reason: t("Loaded from your workspace source tree — not a marketplace install. Remove it by deleting its folder from plugins/."),
    };
  }
  if (entry.system || !entry.removable) {
    return {
      kind: "none",
      label: entry.system ? t("System plugin") : t("Built in"),
      disabled: true,
      reason: entry.system ? t("Bundled harness — managed by Domios") : undefined,
    };
  }
  return { kind: "uninstall", label: t("Uninstall"), disabled: false };
}

/** Whether a secondary Uninstall control should be offered (installed, removable,
 * non-system) — true even when the primary action is Update. */
export function canUninstall(entry: CatalogEntry): boolean {
  return entry.installed && entry.removable && !entry.system;
}
