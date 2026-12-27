import { msg, t } from "@codeterm/chat-core";

export type PluginLifecycleKind = "install" | "update";

/** Facts the host reports about one plugin; the block derives everything it shows from these. */
export interface PluginBlockInfo {
  id: string;
  name: string;
  pitch: string;
  installed: boolean;
  updateAvailable: boolean;
  compatible: boolean;
  blockedReason?: string | null;
  /** Bundled or workspace plugin: Domios manages it, so the card never offers install or update. */
  managed: boolean;
  hasView: boolean;
  pendingReload: boolean;
  version?: string | null;
  remoteVersion?: string | null;
  iconColor?: string | null;
}

export type PluginBlockState =
  | { kind: "loading" }
  | { kind: "unavailable"; message: string }
  | { kind: "missing" }
  | { kind: "ready"; plugin: PluginBlockInfo };

export type PluginStatus = "installed" | "update" | "not-installed";

export interface PluginPrimaryAction {
  kind: PluginLifecycleKind | "open" | "none";
  label: string;
  disabled: boolean;
  reason?: string;
}

const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function parsePluginId(argument: string): string | null {
  const id = argument.trim();
  return PLUGIN_ID.test(id) && !id.includes("..") ? id : null;
}

export function pluginStatus(plugin: PluginBlockInfo): PluginStatus {
  if (!plugin.installed) return "not-installed";
  return plugin.updateAvailable && !plugin.managed ? "update" : "installed";
}

export const PLUGIN_STATUS_LABEL: Record<PluginStatus, string> = {
  installed: msg("Installed"),
  update: msg("Update available"),
  "not-installed": msg("Not installed"),
};

const INCOMPATIBLE = msg("Needs a newer Domios version");
const RESTART = msg("Restart Domios to activate it");

export function pluginPrimaryAction(plugin: PluginBlockInfo): PluginPrimaryAction {
  const blocked = plugin.compatible ? undefined : plugin.blockedReason || t(INCOMPATIBLE);
  switch (pluginStatus(plugin)) {
    case "not-installed":
      return { kind: "install", label: t("Install"), disabled: !!blocked, reason: blocked };
    case "update":
      return { kind: "update", label: t("Update"), disabled: !!blocked, reason: blocked };
    case "installed":
      if (plugin.pendingReload) return { kind: "none", label: t("Open", undefined, "action"), disabled: true, reason: t(RESTART) };
      return plugin.hasView ? { kind: "open", label: t("Open", undefined, "action"), disabled: false } : { kind: "none", label: "", disabled: true };
  }
}

/** The in-place result line after a lifecycle click, judged against the state the host reports afterwards. */
export function pluginLifecycleResult(kind: PluginLifecycleKind, after: PluginBlockState): string {
  if (after.kind !== "ready" || !after.plugin.installed) {
    return kind === "install"
      ? t("Installed, but Domios does not list it yet. Open it in Plugins to check.")
      : t("Updated, but Domios does not list it yet. Open it in Plugins to check.");
  }
  if (after.plugin.pendingReload) {
    return kind === "install"
      ? t("Installed. Restart Domios to activate it.")
      : t("Updated. Restart Domios to activate it.");
  }
  return kind === "install" ? t("Installed.") : t("Updated.");
}
