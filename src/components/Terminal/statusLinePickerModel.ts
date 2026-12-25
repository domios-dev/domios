import { tabMetaParts } from "../../lib/tabMetaLabel";
import { pickerControlOf } from "../../lib/runtimeDeclaredControls";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
import type { RuntimeServiceTierSelection as ServiceTierSelection } from "../../../packages/plugin-sdk/src/agentRuntime";
import type { ModelInfo as PluginModelInfo, RuntimeSettings } from "@codeterm/plugin-sdk";
import { modelSwitchModeSupported } from "../../lib/modelSwitch";
import { agentModelForBadge } from "../../lib/agentLabel";
import { findCatalogueModel } from "../../lib/agentModelName";
import { reasoningEffortsForModel, resolveEffort } from "../../lib/newSessionChoice";
import { groupOptionsByLabel } from "../../lib/optionGroups";
import type { ModelInfo, ProviderDescriptor, ReasoningEffortInfo, Tab } from "../../lib/types";
import { t } from "../../i18n";

export type SwitchTiming = "live" | "live_command" | "next_turn" | "restart_resume";

export type StatusLineSwitchGate =
  | { interactive: true; timing: SwitchTiming; confirmRestart: boolean; note: string }
  | { interactive: false; reason: string };

export interface StatusLineTabFacts {
  hasSession: boolean;
}

export interface PickerModelRow {
  id: string;
  label: string;
  badge?: string;
  current: boolean;
  unavailable: boolean;
}

export interface PickerModelGroup {
  label: string;
  rows: PickerModelRow[];
}

export interface PickerSelection {
  model: string;
  controls?: Record<string, string>;
  effort?: string;
  serviceTier?: ServiceTierSelection;
  runtimeMode?: string;
}

export function pickerSelection(descriptor: ProviderDescriptor, model: string, effort?: string, serviceTier?: ServiceTierSelection, runtimeMode?: string): PickerSelection {
  return {
    model,
    effort,
    ...(descriptor.agent_runtime?.serviceTiers && serviceTier !== undefined ? { serviceTier } : {}),
    ...(descriptor.agent_runtime?.runtimeModes?.length && runtimeMode !== undefined ? { runtimeMode } : {}),
  };
}

export type PickerPlan =
  | { action: "none" }
  | { action: "apply"; selection: PickerSelection }
  | { action: "confirm"; selection: PickerSelection };

export const PICKER_SEARCH_THRESHOLD = 8;

export function pickerHasPrimaryModels(descriptor: ProviderDescriptor): boolean {
  return descriptor.available_models.some((model) => model.primary === true);
}

/**
 * A runtime agent's status-line label reads like every other provider's: model · effort, with the agent's
 * logo beside it. The agent's own name and version are not part of the label (see `runtimeAgentTooltip`).
 */
export function runtimeStatusLineIdentity(state: Pick<AgentRuntimeState, "controls"> | null | undefined, tierLabel?: string, effort?: string, status?: string): string {
  const model = state?.controls?.configOptions?.find(option => pickerControlOf(option) === "model");
  const name = model?.options.find(option => option.value === model.currentValue)?.name ?? model?.currentValue;
  return tabMetaParts(name, tierLabel, effort, status).join(" · ");
}

/** The agent's reported name and version, for the label's tooltip. */
export function runtimeAgentTooltip(identity: { agentName?: string; binaryVersion?: string } | null | undefined): string | undefined {
  return [identity?.agentName, identity?.binaryVersion].filter(Boolean).join(" · ") || undefined;
}

export function pickerHarnessName(descriptor: ProviderDescriptor, identity?: { agentName?: string } | null): string {
  return descriptor.agent_runtime?.launchProfiles ? identity?.agentName?.trim() || descriptor.display_name : descriptor.display_name;
}

export interface ModelFallbackPresentation {
  requestedModel: string;
  actualModel: string;
  requestedLabel: string;
  actualLabel: string;
  reason: string;
  summary: string;
  detail: string;
}

function sameDeclaredModel(
  descriptor: ProviderDescriptor | undefined,
  left: string,
  right: string,
): boolean {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  const entry = findCatalogueModel(descriptor?.available_models, a);
  return entry !== undefined && entry === findCatalogueModel(descriptor?.available_models, b);
}

export function declaredModelLabel(descriptor: ProviderDescriptor | undefined, modelId: string): string {
  return findCatalogueModel(descriptor?.available_models, modelId)?.display_name || modelId;
}

/**
 * Surfaces an honest provider fallback reason without fighting or reverting the
 * provider's actual model. Returns null once the session matches the request.
 */
export function describeModelFallback(
  tab: Pick<
    Tab,
    "agent_session_model" | "agent_provider_resolved_model" | "agent_requested_model" | "model_identity_mismatch" | "model_fallback"
  >,
  descriptor?: ProviderDescriptor,
): ModelFallbackPresentation | null {
  const mismatch = tab.model_identity_mismatch ?? null;
  const fallback = tab.model_fallback ?? null;
  const requestedModel = (mismatch?.requested_model ?? fallback?.requested_model ?? "").trim();
  const actualModel = (mismatch?.actual_model ?? fallback?.actual_model ?? fallback?.provider_resolved_model ?? "").trim();
  if (!requestedModel || !actualModel) return null;
  if (sameDeclaredModel(descriptor, requestedModel, actualModel)) return null;
  if (tab.agent_session_model?.trim() && sameDeclaredModel(descriptor, tab.agent_session_model, requestedModel)) {
    return null;
  }
  const requestedLabel = declaredModelLabel(descriptor, requestedModel);
  const actualLabel = declaredModelLabel(descriptor, actualModel);
  const providerLabel = descriptor?.display_name?.trim() || t("Provider");
  const rawReason = (mismatch?.reason ?? fallback?.reason ?? "").trim();
  const genericMismatch = !rawReason || rawReason === "runtime_session_model_mismatch";
  const reason = genericMismatch ? t("requested {requestedLabel}", { requestedLabel }) : rawReason;
  const summary = t("{providerLabel} switched to {actualLabel}: {reason}", { providerLabel, actualLabel, reason });
  const detail = genericMismatch
    ? t("{providerLabel} ran {actualLabel} instead of requested {requestedLabel}.", { providerLabel, actualLabel, requestedLabel })
    : t("{providerLabel} switched from {requestedLabel} to {actualLabel}: {rawReason}", { providerLabel, requestedLabel, actualLabel, rawReason });
  return { requestedModel, actualModel, requestedLabel, actualLabel, reason, summary, detail };
}

export function statusLineModelName(
  tab: Pick<Tab, "agent_session_model" | "agent_provider_resolved_model" | "agent_requested_model">,
  fallback?: string | null,
): string {
  return agentModelForBadge({
    sessionModel: tab.agent_session_model,
    providerResolvedModel: tab.agent_provider_resolved_model,
    requestedModel: tab.agent_requested_model,
  }) ?? (fallback?.trim() || t("Unknown model"));
}

export function switchTimingNote(timing: SwitchTiming): string {
  if (timing === "live_command" || timing === "live") return t("Applies now");
  if (timing === "next_turn") return t("Applies to the next turn");
  return t("Restarts the session");
}

export function statusLineSwitchGate(
  descriptor: ProviderDescriptor | undefined,
  facts: StatusLineTabFacts,
): StatusLineSwitchGate {
  if (!descriptor) return { interactive: false, reason: "Model choices are still loading" };
  const mode = descriptor.model_switch;
  if (!modelSwitchModeSupported(mode)) {
    return {
      interactive: false,
      reason: `${descriptor.display_name} picks its model when a session starts, so it can't switch mid-session`,
    };
  }
  if (!facts.hasSession) return { interactive: false, reason: "Start the agent to change its model" };
  const timing = mode as SwitchTiming;
  return { interactive: true, timing, confirmRestart: timing === "restart_resume", note: switchTimingNote(timing) };
}

export function matchesModel(model: ModelInfo, candidate: string | null | undefined): boolean {
  const needle = candidate?.trim().toLowerCase();
  if (!needle) return false;
  return model.id.toLowerCase() === needle || model.display_name.toLowerCase() === needle;
}

export function currentModelId(
  descriptor: ProviderDescriptor | undefined,
  candidates: Array<string | null | undefined>,
): string | undefined {
  const candidate = candidates.find((candidate) => candidate?.trim() && !/^(unknown model|default)$/i.test(candidate.trim()))?.trim();
  const model = findCatalogueModel(descriptor?.available_models, candidate);
  return model?.id ?? candidate;
}

/** Adds the session's own model when the provider still knows it but offers it to nobody else. */
export function withRetiredModel(
  descriptor: ProviderDescriptor | undefined,
  controls: RuntimeSettings | undefined,
): ProviderDescriptor | undefined {
  // Not in the generated type until the bindings are regenerated.
  const info = (controls as { modelInfo?: PluginModelInfo } | undefined)?.modelInfo;
  if (!descriptor || !info || info.id !== controls?.model || descriptor.available_models.some((model) => model.id === info.id)) return descriptor;
  return { ...descriptor, available_models: [...descriptor.available_models, {
    id: info.id,
    display_name: info.displayName,
    // Marking the only primary model would hide all others.
    primary: pickerHasPrimaryModels(descriptor) || undefined,
    reasoning_efforts: info.reasoningEfforts?.map((effort) => ({ id: effort.id, display_name: effort.displayName, description: effort.description })),
    default_reasoning_effort: info.defaultReasoningEffort,
  }] };
}

// The model a live session runs stays selectable even when the catalogue has not caught up.
function withSessionModel(models: ModelInfo[], sessionModel: string | undefined): ModelInfo[] {
  const id = sessionModel?.trim();
  if (!id || models.some((model) => matchesModel(model, id))) return models;
  return [...models, { id, display_name: id, primary: true }];
}

function isUnavailable(model: ModelInfo): boolean {
  return model.availability === "unavailable" || (model.availability == null && model.available === false);
}

function matchesQuery(descriptor: ProviderDescriptor, model: ModelInfo, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [model.id, model.display_name, model.group ?? prefixGroupLabel(descriptor, model)].some((text) => text.toLowerCase().includes(needle));
}

function prefixGroupLabel(descriptor: ProviderDescriptor, model: ModelInfo): string {
  const groups = descriptor.model_groups ?? [];
  return groups.find((group) => model.id.startsWith(`${group.id}/`))?.label ?? "";
}

export function pickerModelGroups(
  descriptor: ProviderDescriptor,
  currentModel: string | undefined,
  query = "",
  showAll = false,
  sessionModel: string | undefined = currentModel,
): PickerModelGroup[] {
  const curated = pickerHasPrimaryModels(descriptor) && !showAll && !query.trim();
  const models = withSessionModel(descriptor.available_models, sessionModel).filter((model) =>
    (!curated || model.primary === true) && matchesQuery(descriptor, model, query));
  const toRow = (model: ModelInfo): PickerModelRow => ({
    id: model.id,
    label: model.display_name || model.id,
    badge: model.badge ?? undefined,
    current: model.id ? matchesModel(model, currentModel) : !currentModel?.trim(),
    unavailable: isUnavailable(model),
  });
  const declared = groupOptionsByLabel(models);
  if (declared) return declared.map((group) => ({ label: group.label, rows: group.options.map(toRow) }));
  const routed = groupOptionsByLabel(models.map((model) => ({ model, group: prefixGroupLabel(descriptor, model) })));
  if (routed) {
    return routed.map((group) => ({ label: group.label, rows: group.options.map((entry) => toRow(entry.model)) }));
  }
  const featured = models.filter((model) => model.featured === true);
  const rest = models.filter((model) => model.featured !== true);
  return models.length === 0 ? [] : [{ label: "", rows: [...featured, ...rest].map(toRow) }];
}

export function pickerNeedsSearch(descriptor: ProviderDescriptor): boolean {
  return descriptor.available_models.length > PICKER_SEARCH_THRESHOLD;
}

export function effortChoices(descriptor: ProviderDescriptor, modelId: string | undefined): ReasoningEffortInfo[] {
  return reasoningEffortsForModel(descriptor, modelId);
}

export function effortAfterModelChange(
  descriptor: ProviderDescriptor,
  modelId: string,
  currentEffort: string | undefined,
): string | undefined {
  return resolveEffort(descriptor, modelId, currentEffort);
}

export function planSelection(
  gate: StatusLineSwitchGate,
  current: { model?: string; effort?: string; serviceTier?: ServiceTierSelection; runtimeMode?: string },
  next: PickerSelection,
): PickerPlan {
  if (!gate.interactive) return { action: "none" };
  const sameModel = (current.model ?? "").toLowerCase() === next.model.toLowerCase();
  if (sameModel && current.serviceTier?.id === next.serviceTier?.id && (current.effort ?? undefined) === (next.effort ?? undefined) && current.runtimeMode === next.runtimeMode && !Object.keys(next.controls ?? {}).length) return { action: "none" };
  return { action: gate.confirmRestart ? "confirm" : "apply", selection: next };
}

