import { isPtyBacked } from "./surfaceTab";
import type { Tab } from "./types";
import { t } from "../i18n";

export const SHELL_PURPOSES = ["build", "dev", "qa", "deploy", "logs", "db", "shell"] as const satisfies readonly ShellPurpose[];
export type ShellPurpose = import("../../gen/ShellPurpose").ShellPurpose;

export function isShellPurpose(value: string | undefined): value is ShellPurpose {
  return SHELL_PURPOSES.includes(value as ShellPurpose);
}
export type ShellCommandState = import("../../gen/ShellCommandState").ShellCommandState;

export function isUtilityShell(tab: Tab): boolean {
  return tab.tab_type === "Terminal" && isPtyBacked(tab)
    && !tab.agent_type && !tab.role && !tab.roleless_tracked;
}

export function shellPurposeLabel(purpose: ShellPurpose = "shell"): string {
  return purpose === "shell" ? t("shell") : t("{purpose} shell", { purpose });
}

export function shellStateLabel(state?: ShellCommandState): string {
  if (!state || state.activity === "unknown") return t("unknown");
  if (state.activity === "running") return t("running");
  if (state.last_exit_code == null) return t("idle");
  return state.last_exit_code === 0 ? t("idle, last exit ok") : t("idle, last exit failed ({last_exit_code})", { last_exit_code: state.last_exit_code });
}

export function applyShellState(tab: Tab, ptyId: string, state: ShellCommandState): Tab {
  if (!isUtilityShell(tab) || tab.pty_id !== ptyId) return tab;
  return { ...tab, shell_command_state: state };
}
