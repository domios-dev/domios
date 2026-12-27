import type { AnalyticsGroup, AnalyticsGroupKey, AnalyticsKeyReason } from "@codeterm/plugin-sdk";
import { msg, t } from "@codeterm/chat-core";
import type { SpendChartTone } from "../../../../../src/components/Canvas/missionControl/spendChart";

const REASON_COPY: Record<AnalyticsKeyReason, string> = {
  provider_not_reported: msg("Provider not reported"),
  model_not_reported: msg("Model not reported"),
  effort_not_reported: msg("Effort not reported"),
  no_role: msg("No role"),
  workspace_not_recorded: msg("Workspace not recorded"),
  workspace_deleted: msg("Deleted workspace"),
  no_plan: msg("No plan"),
  plan_deleted: msg("Deleted plan"),
  no_team: msg("No team"),
  team_deleted: msg("Deleted team"),
};

/** Series tones beyond these fold into grey Other. */
export const NAMED_TONES = 4;

export function keyId(key: AnalyticsGroupKey): string {
  const id = key.id === null ? `~${key.reason ?? ""}` : `=${key.id}`;
  return `${key.dimension}|${key.provider ?? ""}|${id}`;
}

/** A null id names nothing; a deleted record keeps its id beside the reason. */
export function keyLabel(key: AnalyticsGroupKey, label: string | null | undefined): string {
  const reason = key.reason ? (REASON_COPY[key.reason] ? t(REASON_COPY[key.reason]) : key.reason) : null;
  if (key.id === null) return reason ?? t("Not reported");
  if (reason) return `${reason} · ${key.id}`;
  return label ?? key.id;
}

export function groupLabels(groups: readonly AnalyticsGroup[]): Map<string, string> {
  const labels = new Map<string, string>();
  const visit = (group: AnalyticsGroup) => {
    labels.set(keyId(group.key), keyLabel(group.key, group.label));
    group.children?.forEach(visit);
  };
  groups.forEach(visit);
  return labels;
}

/** Tones follow the unfiltered ranking, so filtering never repaints a key that stays visible. */
export function toneMap(groups: readonly AnalyticsGroup[]): Map<string, SpendChartTone> {
  const tones = new Map<string, SpendChartTone>();
  let next = 0;
  for (const group of groups) {
    if (group.key.id === null) {
      tones.set(keyId(group.key), "unnamed");
    } else if (next < NAMED_TONES) {
      tones.set(keyId(group.key), next);
      next += 1;
    } else {
      tones.set(keyId(group.key), "other");
    }
  }
  return tones;
}

export function toneFor(tones: ReadonlyMap<string, SpendChartTone>, key: AnalyticsGroupKey): SpendChartTone {
  return tones.get(keyId(key)) ?? (key.id === null ? "unnamed" : "other");
}
