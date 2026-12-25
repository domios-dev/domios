import type { ProviderSwitchStatus } from "./tabProviderMenu";
import { t } from "../../i18n";

export interface ProviderSwitchStatusPhase {
  phase: string;
  error: string | null;
}

export type ProviderSwitchStatusView =
  | { kind: "busy"; label: string }
  | { kind: "complete"; label: string }
  | { kind: "failed"; reason: string };

const terminalPhases = new Set(["completed", "failed"]);

function phaseRank(phase: string): number {
  if (phase === "pending") return 0;
  if (terminalPhases.has(phase)) return 2;
  return 1;
}

export function preferProviderSwitchStatus(
  current: ProviderSwitchStatus | undefined,
  next: ProviderSwitchStatus,
): ProviderSwitchStatus {
  if (!current || current.operation_id !== next.operation_id) return next;
  if (terminalPhases.has(current.phase)) return current;
  if (terminalPhases.has(next.phase)) return next;
  if (phaseRank(current.phase) > phaseRank(next.phase)) return current;
  if (current.phase === next.phase && current.error === next.error) return current;
  return next;
}

export function providerSwitchStatusView(
  status: ProviderSwitchStatusPhase | null,
  targetName: string,
  tabName: string,
  modelName?: string,
): ProviderSwitchStatusView | null {
  if (!status) return null;
  switch (status.phase) {
    case "pending": return { kind: "busy", label: t("Starting {target}…", { target: targetName }) };
    case "running": return { kind: "busy", label: t("Switching to {target}…", { target: targetName }) };
    case "completed": return { kind: "complete", label: t("{tab} now continues on {target}.", { tab: tabName, target: [targetName, modelName].filter(Boolean).join(" · ") }) };
    case "failed": return { kind: "failed", reason: status.error ?? t("The provider switch failed.") };
    default: return { kind: "busy", label: t("Switching to {target}…", { target: targetName }) };
  }
}
