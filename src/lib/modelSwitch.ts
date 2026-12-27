import type { ProviderDescriptor } from "./types";
import { t } from "../i18n";

export function supportsLiveModelSwitch(descriptor: ProviderDescriptor | null | undefined): boolean {
  return modelSwitchModeSupported(descriptor?.model_switch);
}

export function modelSwitchLabel(mode: string | undefined): string {
  if (mode === "live_command") return t("Switches in place");
  if (mode === "next_turn") return t("Next turn");
  if (mode === "live") return t("Live");
  if (mode === "restart_resume") return "Restart/resume";
  return t("Unavailable");
}

export function modelSwitchModeSupported(mode: string | undefined): boolean {
  return mode === "restart_resume" || mode === "live" || mode === "live_command" || mode === "next_turn";
}
