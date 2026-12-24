import { msg, t, tp } from "../../i18n";

const SECTION_LABELS = {
  apps: msg("APPS"),
  managers: msg("MANAGERS"),
  workers: msg("WORKERS"),
  agents: msg("AGENTS"),
  utilities: msg("UTILITIES"),
  jobs: msg("JOBS"),
  services: msg("SERVICES"),
} as const;
export type SidebarSectionKind = keyof typeof SECTION_LABELS;

export function sidebarSectionModel(kind: SidebarSectionKind, count: number, working = 0, hiddenAttention = 0) {
  const total = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const active = Number.isFinite(working) ? Math.min(total, Math.max(0, Math.floor(working))) : 0;
  const attention = Number.isFinite(hiddenAttention) ? Math.min(total, Math.max(0, Math.floor(hiddenAttention))) : 0;
  const label = `${t(SECTION_LABELS[kind])} ${total}`;
  const activity = active > 0 ? tp("{count} working", "{count} working", active) : null;
  const attentionLabel = attention > 0 ? tp("{count} needs attention", "{count} needs attention", attention) : null;
  const accessibleName = [label, activity, attentionLabel].filter(Boolean).join(", ");
  return { label, count: total, working: active, activity, attention, accessibleName };
}
