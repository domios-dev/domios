import type { ProviderDescriptor, Tab } from "./types";
import type { RuntimeServiceTierSelection as ServiceTierSelection } from "../../packages/plugin-sdk/src/agentRuntime";
import { getLocale, msg, t } from "../i18n";

const EFFORT_LOWER_LABELS: Record<string, string> = {
  default: msg("default"),
  none: msg("none"),
  off: msg("off"),
  minimal: msg("minimal"),
  low: msg("low"),
  medium: msg("medium"),
  high: msg("high"),
  xhigh: msg("xhigh"),
  max: msg("max"),
};

const EFFORT_TITLE_LABELS: Record<string, string> = {
  default: msg("Default"),
  none: msg("None"),
  off: msg("Off"),
  minimal: msg("Minimal"),
  low: msg("Low"),
  medium: msg("Medium"),
  high: msg("High"),
  xhigh: msg("Xhigh"),
  max: msg("Max"),
};

export function effortDisplayLabel(
  effort: string | null | undefined,
  options?: { lowercase?: boolean; fallback?: string },
): string | undefined {
  const trimmed = effort?.trim();
  if (!trimmed) return undefined;
  const key = trimmed.toLowerCase();
  const table = options?.lowercase ? EFFORT_LOWER_LABELS : EFFORT_TITLE_LABELS;
  const matched = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
  if (matched) {
    if (options?.fallback && getLocale() === "en") return options.fallback;
    return t(matched);
  }
  if (options?.fallback) return options.fallback;
  return options?.lowercase ? trimmed : `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

export function tabMetaParts(model: string | null | undefined, tierLabel: string | undefined, role?: string | null, status?: string | null, identity?: {agentName?:string; binaryVersion?:string} | null): string[] {
  return [identity?.agentName, identity?.binaryVersion, model, tierLabel, role, status].filter((part): part is string => Boolean(part));
}

export function confirmedTabServiceTier(tab: Tab, descriptor: ProviderDescriptor | undefined): ServiceTierSelection | undefined {
  if (!descriptor?.agent_runtime?.serviceTiers) return undefined;
  const confirmed = tab.agent_runtime_config?.confirmedServiceTier;
  if (!confirmed || confirmed.sessionId !== tab.agent_session_id || !confirmed.bindingNonce
    || confirmed.bindingNonce !== tab.session_binding_nonce) return undefined;
  return confirmed.selection;
}

export function serviceTierLabel(descriptor: ProviderDescriptor | undefined, selection: ServiceTierSelection | undefined): string | undefined {
  if (!selection?.id) return undefined;
  return (descriptor?.agent_runtime?.serviceTiers?.find(tier => tier.id === selection.id)?.name ?? selection.id).toLowerCase();
}

export function tabServiceTierAvailability(tab: Tab) {
  const binding = tab.agent_runtime_config?.serviceTierAvailabilityBinding;
  return binding?.sessionId === tab.agent_session_id && binding?.bindingNonce && binding.bindingNonce === tab.session_binding_nonce
    ? tab.agent_runtime_config?.serviceTierAvailability : undefined;
}
