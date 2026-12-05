import { createNoticePublisher } from "../../lib/notices";
import type { RuntimeAskScope, RuntimeServiceTierSelection as ServiceTierSelection } from "../../../packages/plugin-sdk/src/agentRuntime";
import { confirmedTabServiceTier, serviceTierLabel, tabServiceTierAvailability, tabMetaParts } from "../../lib/tabMetaLabel";
import { tierAfterModelChange } from "./serviceTierPickerModel";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Check, ChevronDown, RotateCw, Search, X } from "lucide-react";
import { MultiplexerActionsContext } from "../../store/multiplexer/context";
import type { ProviderDescriptor, Tab } from "../../lib/types";
import { useAgentDescriptor } from "../../lib/useAgentDescriptor";
import { useTabAccounts } from "../../hooks/useAccountSelectors";
import { accountIdentity, tabAccountIndicator } from "../shared/accountChoices";
import { AccountAvatar } from "../shared/AccountAvatar";
import type { ProviderAccountRow } from "../../hooks/providerAccountsTypes";
import { getModelCatalogueRefreshApi, refreshFailureToast } from "../../lib/modelCatalogueRefresh";
import { getTabModelApi } from "../Sidebar/tabModelApi";
import { modelSwitchFailure, runtimeBusy } from "../../lib/modelSwitchFailure";
import { BusySpinner } from "../shared/BusyState";
import { UI_BUTTON } from "../shared/design";
import { AgentIcon } from "../AgentIcon";
import { ProviderGlyph } from "../ProviderGlyph";
import { runtimeAgentLabel } from "../../lib/tabProvider";
import { selectRuntimeControl, setHostApprovals } from "../../lib/runtimeDeclaredControls";
import { declaredAskScope, hostApprovalsChoice, hostFullAccessOverride, pickerSections, pickerDescriptor, type HostApprovalsValue } from "../../lib/pickerSettings";
import { PickerSettingSection } from "./PickerSettingSection";
import {
  currentModelId,
  describeModelFallback,
  effortAfterModelChange,
  matchesModel,
  pickerModelGroups,
  pickerNeedsSearch,
  pickerHasPrimaryModels,
  planSelection,
  pickerSelection,
  statusLineSwitchGate,
  runtimeAgentTooltip,
  pickerHarnessName,
  type ModelFallbackPresentation,
  type PickerSelection,
  type StatusLineTabFacts,
} from "./statusLinePickerModel";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { DropdownGroupLabel } from "../shared/DropdownMenu";

import { readPickerGroupExpansion, readPickerShowAll, writePickerGroupExpansion, writePickerShowAll } from "./statusLinePickerPreference";

const PICKER_WIDTH = 300;
const OPTION_SELECTOR = '[role="option"]:not([aria-disabled="true"])';
const GROUP_SELECTOR = 'button[data-model-group]';
const FOOTER_BUTTON = {
  ghost: `${UI_BUTTON.ghost} ${UI_BUTTON.compact}`,
  primary: `${UI_BUTTON.primary} ${UI_BUTTON.compact}`,
} as const;

/** The status-line identity for a tab, made switchable when its provider declares it. */
type TabPickerProps = { tab: Tab; label: string; triggerLabel?: string; unavailableModel?: string };

export function TabStatusLineModelPicker(props: TabPickerProps) {
  const descriptor = useAgentDescriptor(props.tab.agent_type);
  return descriptor?.accounts ? <AccountStatusLineModelPicker {...props} descriptor={descriptor} />
    : <TabModelIdentity {...props} descriptor={descriptor} />;
}

function AccountStatusLineModelPicker(props: TabPickerProps & { descriptor: ProviderDescriptor }) {
  const accounts = useTabAccounts(props.tab);
  const account = tabAccountIndicator(accounts.snapshot, accounts.currentAccountId);
  return <TabModelIdentity {...props} account={account} />;
}

function TabModelIdentity({ tab, label, descriptor, account, triggerLabel, unavailableModel }: TabPickerProps & { descriptor: ProviderDescriptor | undefined; account?: ProviderAccountRow | null }) {
  const effort = tab.reasoning_effort_identity;
  const unavailable = [...(tab.agent_runtime_state?.unavailableModels ?? []), ...(account?.unavailableModels ?? [])];
  if (descriptor && (unavailable.length || unavailableModel)) {
    const available_models = descriptor.available_models.map(model =>
      unavailable.includes(model.id) || model.id === unavailableModel
        ? { ...model, available: false, availability: "unavailable" as const }
        : model);
    if (unavailableModel && available_models.every(model => model.id !== unavailableModel)) {
      available_models.push({ id: unavailableModel, display_name: unavailableModel, available: false, availability: "unavailable" });
    }
    descriptor = { ...descriptor, available_models };
  }
  return (
    <StatusLineModelPicker
      tab={tab}
      tabId={tab.id}
      descriptor={descriptor}
      runtimeControls={tab.agent_runtime_state?.controls}
      runtimeIdentity={tab.agent_runtime_state}
      facts={{ hasSession: Boolean(tab.pty_id) || tab.backing?.kind === "chat_backend" }}
      label={label}
      triggerLabel={triggerLabel}
      account={account}
      modelCandidates={[tab.agent_session_model, tab.agent_provider_resolved_model, tab.agent_requested_model]}
      currentServiceTier={confirmedTabServiceTier(tab, descriptor)}
      serviceTierAvailability={tabServiceTierAvailability(tab)}
      currentRuntimeMode={tab.structured_runtime_mode ?? undefined}
      currentEffort={effort?.actual ?? effort?.resolved ?? effort?.requested ?? undefined}
      modelFallback={describeModelFallback(tab, descriptor)}
      pendingSelection={tab.pending_model_selection ?? (tab.pending_model_switch_observation ? {
        model: tab.pending_model_switch_observation.launched_model,
        effort: effort?.resolved ?? null,
      } : undefined)}
    />
  );
}

export function StatusLineModelPicker({
  tab,
  tabId,
  descriptor,
  facts,
  label,
  triggerLabel,
  account,
  modelCandidates,
  currentEffort,
  currentServiceTier,
  currentRuntimeMode,
  serviceTierAvailability,
  modelFallback,
  pendingSelection,
  runtimeControls,
  runtimeIdentity,
}: {
  tab?: Tab;
  tabId: string;
  runtimeControls?: import("@codeterm/plugin-sdk").RuntimeSettings;
  runtimeIdentity?: {agentName?:string;binaryVersion?:string} | null;
  descriptor: ProviderDescriptor | undefined;
  facts: StatusLineTabFacts;
  label: string;
  triggerLabel?: string;
  account?: ProviderAccountRow | null;
  modelCandidates: Array<string | null | undefined>;
  currentEffort: string | undefined;
  currentServiceTier?: ServiceTierSelection;
  currentRuntimeMode?: string;
  serviceTierAvailability?: Record<string,readonly import("../../../packages/plugin-sdk/src/agentRuntime").RuntimeServiceTier[]>;
  modelFallback?: ModelFallbackPresentation | null;
  pendingSelection?: { model: string; effort: string | null; confirmation_pending?: boolean };
}) {
  const hostApprovals = tab ? hostApprovalsChoice(descriptor, tab.agent_runtime_config, runtimeControls) : undefined;
  const hostAskScope = tab ? declaredAskScope(descriptor, tab.agent_runtime_config) : undefined;
  const hostFullAccess = tab ? hostFullAccessOverride(descriptor, tab.agent_runtime_config, runtimeControls) : false;
  const settings = pickerSections({ descriptor, controls: runtimeControls, model: currentModelId(descriptor, modelCandidates), effort: currentEffort, runtimeMode: currentRuntimeMode, serviceTier: currentServiceTier, serviceTierAvailability, hostApprovals, hostAskScope, hostFullAccess });
  const modelSection = settings.find(section => section.category === "model");
  const effortSection = settings.find(section => section.category === "effort");
  const configModel = modelSection?.applyTarget.kind === "config";
  if (descriptor) descriptor = pickerDescriptor(descriptor, settings);
  if (effortSection?.applyTarget.kind === "config") currentEffort = effortSection.current;
  const currentModel = configModel ? modelSection.current || runtimeControls?.model : currentModelId(descriptor, [runtimeControls?.model, ...modelCandidates]);
  const [open, setOpen] = useState(false);
  const [applied, setApplied] = useState<PickerSelection | null>(null);
  const [applying, setApplying] = useState(false);
  const [failure, setFailure] = useState<{ message: string; selection: PickerSelection; busy?: boolean } | null>(null);
  const appliedRef = useRef<PickerSelection | null>(null);
  const latestApply = useRef(0);
  appliedRef.current = applied;
  const restartBased = descriptor?.model_switch === "restart_resume";
  const gate = statusLineSwitchGate(descriptor, {
    hasSession: facts.hasSession || (restartBased && (applying || Boolean(pendingSelection))),
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const actions = useContext(MultiplexerActionsContext);
  const commitRef = useRef<(selection: PickerSelection, restart: boolean) => Promise<void>>(async () => undefined);
  useEffect(() => {
    if (!descriptor || !applied || (restartBased && applying)) return;
    const pendingReached = restartBased && pendingSelection
      && selectionReached(descriptor, applied, pendingSelection.model, pendingSelection.effort ?? undefined, currentServiceTier, currentRuntimeMode);
    if (pendingReached || selectionReached(descriptor, applied, currentModel, currentEffort, currentServiceTier, currentRuntimeMode)) {
      setApplied(null);
    }
  }, [descriptor, applied, restartBased, applying, pendingSelection, currentModel, currentEffort, currentServiceTier, currentRuntimeMode]);
  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }, []);
  const commit = useCallback(async (selection: PickerSelection, restart: boolean) => {
    const request = ++latestApply.current;
    const previous = appliedRef.current;
    setApplied(selection.controls ? null : selection);
    setApplying(true);
    setFailure(null);
    close();
    try {
      const target = { threadId: tab?.agent_session_id, bindingNonce: tab?.session_binding_nonce, epoch: tab?.agent_runtime_state?.epoch };
      for (const section of settings) {
        const value = selection.controls?.[section.id];
        if (value === undefined || value === section.current) continue;
        if (section.applyTarget.kind === "host_approvals") await setHostApprovals(tabId, value === "allow_all");
        else await selectRuntimeControl(tabId, target, section.applyTarget.kind === "config" ? section.applyTarget.id : "", value, section.applyTarget.kind === "session");
      }
      if (!(restartBased && (applying || pendingSelection)) && selection.model === (currentModel ?? "") && selection.effort === currentEffort && selection.runtimeMode === currentRuntimeMode && selection.serviceTier?.id === currentServiceTier?.id) return;
      const api = getTabModelApi();
      if (configModel) {
        if (modelSection?.applyTarget.kind === "config" && selection.model !== modelSection.current) await selectRuntimeControl(tabId, target, modelSection.applyTarget.id, selection.model);
        if (effortSection?.applyTarget.kind === "config" && selection.effort && selection.effort !== effortSection.current) await selectRuntimeControl(tabId, target, effortSection.applyTarget.id, selection.effort);
      } else if (restart) {
        if (!api.restartAndSwitchModel) throw new Error("Restart fallback is unavailable");
        const result = await api.restartAndSwitchModel(tabId, selection.model, selection.effort, selection.runtimeMode);
        if (result?.staged && !restartBased && request === latestApply.current) setApplied(null);
      } else {
        const result = selection.runtimeMode === undefined && selection.serviceTier === undefined
          ? await api.switchModel(tabId, selection.model, selection.effort)
          : await api.switchModel(tabId, selection.model, selection.effort, selection.runtimeMode, selection.serviceTier);
        if (result?.staged && !restartBased && request === latestApply.current) setApplied(null);
      }
    } catch (error) {
      if (request !== latestApply.current) return;
      setApplied(previous);
      const failure = modelSwitchFailure(error, descriptor?.transport === "chat_backend");
      const busy = runtimeBusy(error);
      if (Object.keys(selection.controls ?? {}).length) {
        setFailure({ message: failure.message, selection, busy });
        setOpen(true);
      }
      actions && createNoticePublisher(actions)({ kind: "toast", id: `model-switch:${tabId}`,
        tabId: tabId,
        workspaceId: null,
        title: busy ? "Model not changed yet" : "Model switch did not apply",
        detail: failure.message,
        severity: busy ? "Info" : "Warning",
        lifetimeMs: busy ? 6000 : 15000,
        actions: restart || !failure.restartAvailable ? undefined : [{ label: "Restart and resume", run: () => void commitRef.current(selection, true) }] });
    } finally {
      if (request === latestApply.current) setApplying(false);
    }
  }, [actions, applying, close, descriptor?.transport, tabId, tab, configModel, modelSection, effortSection, settings, currentModel, currentEffort, currentRuntimeMode, currentServiceTier, restartBased, pendingSelection]);
  commitRef.current = commit;

  const pending: PickerSelection | undefined = pendingSelection ? { model: pendingSelection.model, effort: pendingSelection.effort ?? undefined } : undefined;
  const selection = (restartBased ? applied : null) ?? pending ?? applied
    ?? { model: currentModel ?? "", effort: currentEffort, ...(descriptor?.agent_runtime?.serviceTiers ? { serviceTier: currentServiceTier } : {}), ...(descriptor?.agent_runtime?.runtimeModes?.length ? { runtimeMode: currentRuntimeMode } : {}) };
  const modelName = descriptor?.available_models.find((model) => matchesModel(model, selection.model))?.display_name
    || selection.model;
  const afterTurn = Boolean(pendingSelection);
  const confirmedModelName = modelName;
  const tierLabel = serviceTierLabel(descriptor, currentServiceTier);
  const selectionStatus = pendingSelection?.confirmation_pending ? "Switch sent; confirms when this turn ends" : afterTurn ? (restartBased ? "pending" : "after this turn") : undefined;
  // The logo names the agent; the agent's reported name and version live only in the tooltip, never in the label.
  const providerName = descriptor?.display_name ?? label.split(" · ")[0];
  const identity = account ? accountIdentity(account, providerName) : null;
  const accountTitle = identity ? `Account: ${identity}` : null;
  const avatar = account && <AccountAvatar account={account} other size={16} />;
  const labelParts = tabMetaParts(confirmedModelName || providerName, tierLabel, selection.effort, selectionStatus);
  const displayedLabel = labelParts.join(" · ");
  // The name and its qualifiers stay separate spans so the composer can show "Name effort" with a quieter effort.
  const labelText = labelParts.length < 2 ? displayedLabel : <>
    <span className="ct-status-identity__name">{labelParts[0]}</span>
    <span className="ct-status-identity__meta"><span className="ct-status-identity__sep"> · </span>{labelParts.slice(1).join(" · ")}</span>
  </>;
  const harnessTitle = (tab ? runtimeAgentLabel(tab) : null) ?? runtimeAgentTooltip(runtimeIdentity) ?? providerName;
  const glyph = descriptor ? (
    <span aria-hidden="true" className="ct-status-identity__glyph" data-testid="status-harness-glyph" title={harnessTitle}>
      {tab ? <AgentIcon providerId={descriptor.id} tab={tab} title={harnessTitle} />
        : <ProviderGlyph iconSvg={descriptor.icon_svg} iconColor={descriptor.icon_color} iconHint={descriptor.icon_hint} />}
    </span>
  ) : null;

  const visibleFallback = !applying && !pendingSelection && !applied ? modelFallback ?? null : null;

  if (!gate.interactive || !descriptor) {
    return (
      <span className="ct-status-identity-wrap">
        <span className="ct-status-identity ct-status-identity--static" title={[gate.interactive ? harnessTitle : gate.reason, visibleFallback?.detail, accountTitle].filter(Boolean).join("\n")}>
          {glyph}
          <span className="ct-status-identity__text">{labelText}</span>
          {avatar}
        </span>
        {visibleFallback && (
          <span className="ct-status-identity__fallback" role="status" data-testid="status-model-fallback" title={visibleFallback.detail}>
            {visibleFallback.summary}
          </span>
        )}
      </span>
    );
  }

  return (
    <span className="ct-status-identity-wrap" data-applying={applying || undefined}>
      <button
        ref={triggerRef}
        type="button"
        className="ct-status-identity"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerLabel ?? `Change model, currently ${displayedLabel}${identity ? `, account ${identity}` : ""}`}
        title={["Change model", visibleFallback?.detail, accountTitle].filter(Boolean).join("\n")}
        data-testid="status-model-trigger"
        onClick={() => setOpen((value) => !value)}
      >
        {glyph}
        <span className="ct-status-identity__text">{triggerLabel ?? labelText}</span>
        {avatar}
        <ChevronDown size={12} strokeWidth={2.25} aria-hidden className="ct-status-identity__chevron" />
      </button>
      {/* Applying is shown, not written: the name pulses while the switch lands; the word stays for screen readers. */}
      {applying && <span className="ct-status-identity__pending sr-only" role="status">Applying…</span>}
      {visibleFallback && (
        <span className="ct-status-identity__fallback" role="status" data-testid="status-model-fallback" title={visibleFallback.detail}>
          {visibleFallback.summary}
        </span>
      )}
      {open && (
        <ModelPickerPopover
          harnessName={pickerHarnessName(descriptor, runtimeIdentity)}
          key={descriptor.id}
          descriptor={descriptor}
          sessionScopedModels={configModel}
          gate={gate}
          runtimeControls={runtimeControls}
          hostApprovals={hostApprovals}
          hostAskScope={hostAskScope}
          hostFullAccess={hostFullAccess}
          triggerRef={triggerRef}
          currentModel={restartBased && (pending || applied) ? selection.model : currentModel}
          currentServiceTier={selection.serviceTier}
          currentRuntimeMode={selection.runtimeMode}
          serviceTierAvailability={serviceTierAvailability}
          currentEffort={selection.effort}
          busy={applying && !restartBased}
          failure={failure}
          onCommit={(selection, restart) => void commit(selection, restart)}
          onClose={() => {
            if (!pendingSelection?.confirmation_pending) void getTabModelApi().cancelStagedModel?.(tabId).then(() => { setApplied(null); }).catch((error: unknown) => {
              setFailure({ message: String(error), selection });
            });
            setFailure(null); close();
          }}
        />
      )}
    </span>
  );
}

function selectionReached(
  descriptor: ProviderDescriptor,
  selection: PickerSelection,
  currentModel: string | undefined,
  currentEffort: string | undefined,
  currentServiceTier: ServiceTierSelection | undefined,
  currentRuntimeMode: string | undefined,
): boolean {
  const model = descriptor.available_models.find((entry) => entry.id === selection.model);
  const modelReached = model ? matchesModel(model, currentModel) : selection.model === currentModel;
  return modelReached && selection.effort === currentEffort && selection.serviceTier?.id === currentServiceTier?.id && selection.runtimeMode === currentRuntimeMode;
}

export function ModelPickerPopover({
  harnessName,
  descriptor,
  sessionScopedModels = false,
  gate,
  triggerRef,
  currentModel,
  currentEffort,
  currentServiceTier,
  currentRuntimeMode,
  serviceTierAvailability,
  showReasoning = true,
  showAdvanced = true,
  showCurrentModel = true,
  immediate = false,
  runtimeControls,
  hostApprovals,
  hostAskScope,
  hostFullAccess,
  busy,
  failure,
  onCommit,
  onClose,
}: {
  harnessName?: string;
  descriptor: ProviderDescriptor;
  sessionScopedModels?: boolean;
  gate: Extract<ReturnType<typeof statusLineSwitchGate>, { interactive: true }>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  currentModel: string | undefined;
  currentEffort: string | undefined;
  currentServiceTier?: ServiceTierSelection;
  currentRuntimeMode?: string;
  serviceTierAvailability?: Record<string,readonly import("../../../packages/plugin-sdk/src/agentRuntime").RuntimeServiceTier[]>;
  showReasoning?: boolean;
  /** Off where the caller keeps only model and effort, so speed, mode and runtime controls would be dropped. */
  showAdvanced?: boolean;
  showCurrentModel?: boolean;
  immediate?: boolean;
  runtimeControls?: import("@codeterm/plugin-sdk").RuntimeSettings;
  hostApprovals?: HostApprovalsValue;
  hostAskScope?: RuntimeAskScope;
  hostFullAccess?: boolean;
  busy: boolean;
  failure: { message: string; selection: PickerSelection; busy?: boolean } | null;
  onCommit: (selection: PickerSelection, restart: boolean) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const actions = useContext(MultiplexerActionsContext);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [showAll, setShowAll] = useState(() => readPickerShowAll(descriptor.id));
  const [expansion, setExpansion] = useState(() => readPickerGroupExpansion(descriptor.id));
  const [staged, setStaged] = useState<PickerSelection | null>(
    failure?.selection ?? pickerSelection(descriptor, currentModel ?? "", currentEffort, currentServiceTier, currentRuntimeMode),
  );
  const [confirming, setConfirming] = useState<PickerSelection | null>(null);
  const [restartFallback, setRestartFallback] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const refreshUnavailable = sessionScopedModels || descriptor.agent_runtime?.launchProfiles != null;
  const [error, setError] = useState<string | null>(failure?.busy ? null : failure?.message ?? null);
  const browseGroups = pickerModelGroups(descriptor, staged?.model, "", showAll || immediate, currentModel);
  const searchable = pickerNeedsSearch(descriptor) || browseGroups.length > 1;
  const groups = searchOpen ? pickerModelGroups(descriptor, staged?.model, query, true, currentModel) : browseGroups;
  const currentGroup = browseGroups.find(group => group.rows.some(row =>
    matchesModel({ id: row.id, display_name: row.label }, currentModel)));
  const sections = pickerSections({ descriptor, controls: runtimeControls, model: staged?.model ?? currentModel, effort: staged?.effort ?? currentEffort, runtimeMode: staged?.runtimeMode ?? currentRuntimeMode, serviceTier: staged?.serviceTier ?? currentServiceTier, serviceTierAvailability, hostApprovals, hostAskScope, hostFullAccess });
  const effortSetting = sections.find(section => section.category === "effort");
  const extraSettings = showAdvanced ? sections.filter(section => section.category !== "model" && section.category !== "effort") : [];
  const stagedEffort = staged ? effortAfterModelChange(descriptor, staged.model, staged.effort) : undefined;
  const selectionPlan = staged ? planSelection(gate, { model: currentModel, effort: currentEffort, ...(descriptor?.agent_runtime?.serviceTiers ? { serviceTier: currentServiceTier } : {}), ...(descriptor.agent_runtime?.runtimeModes?.length ? { runtimeMode: currentRuntimeMode } : {}) }, staged) : { action: "none" };

  // Picking a model is the intent; search is opt-in, so the list takes focus and the field only when opened.
  useLayoutEffect(() => {
    if (searchOpen) {
      searchRef.current?.focus({ preventScroll: true });
      return;
    }
    const selected = popoverRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
    (selected ?? popoverRef.current?.querySelector<HTMLElement>(`${OPTION_SELECTOR}, ${GROUP_SELECTOR}`))?.focus({ preventScroll: true });
  }, [searchOpen]);

  function apply(selection: PickerSelection, restart = false) {
    if (busy) return;
    onCommit(selection, restart);
  }

  function choose(next: PickerSelection) {
    setRestartFallback(false);
    setStaged(next);
    setConfirming(null);
    setError(null);
  }

  function commit(selection = staged) {
    if (busy || !selection) return;
    const plan = planSelection(gate, { model: currentModel, effort: currentEffort, ...(descriptor.agent_runtime?.serviceTiers ? { serviceTier: currentServiceTier } : {}), ...(descriptor.agent_runtime?.runtimeModes?.length ? { runtimeMode: currentRuntimeMode } : {}) }, selection);
    if (plan.action === "confirm") setConfirming(plan.selection);
    if (plan.action === "apply") apply(plan.selection);
  }

  function withModel(model: string): PickerSelection {
    return { ...staged, model, serviceTier:tierAfterModelChange(staged?.serviceTier,serviceTierAvailability?.[model]), effort: effortAfterModelChange(descriptor, model, staged?.effort ?? currentEffort) };
  }

  function chooseModel(model: string) {
    const next = withModel(model);
    if (immediate) {
      apply(next);
      return;
    }
    choose(next);
    closeSearch();
  }

  /** Enter on a focused row picks that row's model and commits it, rather than the selection staged before. */
  function pickModel(model: string) {
    const next = withModel(model);
    choose(next);
    closeSearch();
    commit(next);
  }

  // Searching swaps the settings for results inside the same box, so the picker keeps the height it opened with.
  const [frozenHeight, setFrozenHeight] = useState<number | null>(null);
  function openSearch() {
    setFrozenHeight(popoverRef.current?.getBoundingClientRect().height ?? null);
    setSearchOpen(true);
  }
  function closeSearch() {
    setSearchOpen(false);
    setQuery("");
    setFrozenHeight(null);
  }

  async function refresh() {
    setRefreshing(true);
    const raise = (reason: string | undefined) => actions && createNoticePublisher(actions)(refreshFailureToast(descriptor.id, reason, (text) => navigator.clipboard?.writeText(text)));
    try {
      const outcome = await getModelCatalogueRefreshApi().refresh(descriptor.id);
      if (!outcome.refreshed) raise(outcome.reason);
    } catch (failure) {
      raise(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setRefreshing(false);
    }
  }

  function onListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(`${OPTION_SELECTOR}, ${GROUP_SELECTOR}`));
    if (options.length === 0) return;
    const index = options.indexOf(document.activeElement as HTMLElement);
    const target = event.key === "ArrowDown" ? options[Math.min(options.length - 1, index + 1)]
      : event.key === "ArrowUp" ? options[Math.max(0, index - 1)]
        : event.key === "Home" ? options[0]
          : event.key === "End" ? options[options.length - 1] : null;
    if (!target) return;
    event.preventDefault();
    target.focus();
  }

  function setGroupExpanded(label: string, expanded: boolean) {
    const next = new Map(expansion).set(label, expanded);
    setExpansion(next);
    writePickerGroupExpansion(descriptor.id, next);
  }

  const stagedLabel = descriptor.available_models.find((model) => model.id === confirming?.model)?.display_name
    ?? confirming?.model;

  return (
    <AnchoredPopover open anchor={triggerRef} placement="top-start" width={PICKER_WIDTH} onClose={onClose}
      portalContainer={triggerRef.current?.closest('[aria-modal="true"]')}>
    <div
      ref={popoverRef}
      role="dialog"
      aria-labelledby={titleId}
      data-testid="status-model-picker"
      className="ct-menu ct-model-picker"
      style={{ width: PICKER_WIDTH, maxHeight: "min(440px, calc(100dvh - 24px))", maxWidth: "100%", overflowY: "auto", ...(frozenHeight ? { height: frozenHeight } : {}) }}
      onKeyDown={(event) => {
        if (event.code !== "Escape" && event.code !== "Enter" && event.code !== "NumpadEnter") return;
        if (event.code !== "Escape" && (event.target as HTMLElement).closest("button, summary")) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.code === "Escape") onClose();
        else if (confirming) void apply(confirming, restartFallback);
        else if (!immediate) commit();
      }}
    >
      <div className="ct-model-picker__head">
        <span id={titleId} className="ct-model-picker__title">{harnessName ?? descriptor.display_name}</span>
        {searchable && !searchOpen && (
          <button
            type="button"
            className="ct-model-picker__refresh"
            aria-label="Search models"
            title="Search models"
            onClick={openSearch}
          >
            <Search size={13} aria-hidden />
          </button>
        )}
        <button
          type="button"
          className="ct-model-picker__refresh"
          aria-label={refreshUnavailable ? "Model refresh unavailable" : "Refresh models"}
          title={refreshUnavailable ? "Model refresh is unavailable for session or profile choices." : "Refresh models"}
          disabled={refreshing || refreshUnavailable}
          onClick={() => void refresh()}
        >
          <BusySpinner icon={RotateCw} size={13} spinning={refreshing} />
        </button>
      </div>
      {searchable && searchOpen && (
        <div className="relative">
          <input
            ref={searchRef}
            type="text"
            className="ct-model-picker__search"
            style={{ paddingRight: 30 }}
            aria-label="Search models"
            placeholder="Search models"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeSearch();
                return;
              }
              if (event.key !== "ArrowDown") return;
              event.preventDefault();
              popoverRef.current?.querySelector<HTMLElement>(OPTION_SELECTOR)?.focus();
            }}
          />
          <button
            type="button"
            className="ct-model-picker__refresh"
            aria-label="Close search"
            title="Close search"
            style={{ position: "absolute", right: 4, top: "50%", transform: "translateY(-50%)" }}
            onClick={closeSearch}
          >
            <X size={13} aria-hidden />
          </button>
        </div>
      )}
      <div className="ct-model-picker__list" onKeyDown={onListKeyDown}>
        {groups.length === 0 && <p className="ct-model-picker__empty">{query.trim() ? `No model matches “${query.trim()}”.` : "Model catalogue is unavailable."}</p>}
        {groups.map((group, index) => {
          const collapsible = Boolean(group.label) && !searchOpen;
          const expanded = !collapsible || (expansion.get(group.label) ?? (groups.length === 1 || group === (currentGroup ?? groups[0])));
          const groupId = `${titleId}-group-${index}`;
          const count = `${group.rows.length} ${group.rows.length === 1 ? "model" : "models"}`;
          return (
            <div key={group.label}>
              {collapsible ? (
                <DropdownGroupLabel
                  data-model-group=""
                  expanded={expanded}
                  aria-controls={groupId}
                  aria-label={`${group.label}, ${count}, ${expanded ? "expanded" : "collapsed"}`}
                  onClick={() => setGroupExpanded(group.label, !expanded)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    event.preventDefault();
                    const open = event.key === "ArrowRight";
                    if (open !== expanded) setGroupExpanded(group.label, open);
                  }}
                >
                  {group.label}
                </DropdownGroupLabel>
              ) : group.label && <div className="ct-menu-caption">{group.label}</div>}
              <div id={groupId} role="listbox" aria-label={group.label || "Models"} hidden={!expanded}>
                {expanded && group.rows.map((row) => {
                  const isCurrent = showCurrentModel && matchesModel({ id: row.id, display_name: row.label }, currentModel);
                  return (
                  <div
                    key={row.id}
                    role="option"
                    tabIndex={-1}
                    aria-label={[row.label, row.badge, isCurrent ? "current" : null].filter(Boolean).join(", ")}
                    aria-selected={row.current}
                    aria-disabled={row.unavailable || busy || undefined}
                    data-current={isCurrent || undefined}
                    className="ct-menu-row ct-model-picker__option"
                    title={row.unavailable ? "Not available on this account" : row.id}
                    onClick={() => { if (!row.unavailable && !busy) chooseModel(row.id); }}
                    onKeyDown={(event) => {
                      const enter = event.code === "Enter" || event.code === "NumpadEnter";
                      if (event.code !== "Space" && !enter) return;
                      event.preventDefault();
                      event.stopPropagation();
                      if (row.unavailable || busy) return;
                      if (enter && !immediate) pickModel(row.id);
                      else chooseModel(row.id);
                    }}
                  >
                    <span className="ct-model-picker__name">{row.label}</span>
                    {row.badge && <span className="ct-model-picker__badge">{row.badge}</span>}
                    {isCurrent && <span className="ct-model-picker__current">current</span>}
                    {row.current && <Check size={13} strokeWidth={2.5} aria-hidden="true" className="ct-model-picker__check" />}
                  </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      {!immediate && !searchOpen && pickerHasPrimaryModels(descriptor) && (
        <button
          type="button"
          className="ct-menu-row ct-model-picker__toggle"
          aria-pressed={showAll}
          onClick={() => {
            const next = !showAll;
            setShowAll(next);
            writePickerShowAll(descriptor.id, next);
          }}
        >
          {showAll ? "Show primary models" : "Show all models"}
        </button>
      )}
      {!immediate && <div role="separator" className="ct-menu-separator" />}
      {!searchOpen && ((showReasoning && effortSetting) || extraSettings.length > 0) && (
        <div className="ct-model-picker__settings">
          {showReasoning && effortSetting && stagedEffort && <PickerSettingSection section={{ ...effortSetting, current: stagedEffort }} busy={busy}
            onChange={effort => { if (staged && !busy) choose({ ...staged, effort }); }} />}
          {extraSettings.length > 0 && <details className="ct-model-picker__extras" onToggle={event => {
            const details = event.currentTarget;
            if (details.open) requestAnimationFrame(() => {
              if (details.isConnected && details.open) details.querySelector("summary")?.scrollIntoView({ block: "nearest" });
            });
          }}>
            <summary className="ct-menu-row ct-model-picker__extras-summary">
              <span className="ct-model-picker__extras-title">Advanced</span>
              <ChevronDown aria-hidden size={14} strokeWidth={2} className="ct-model-picker__extras-chevron" />
            </summary>
            <div className="ct-model-picker__extras-rows">
              {extraSettings.map(section => <PickerSettingSection key={`${section.applyTarget.kind}:${section.id}`} section={{ ...section, current: staged?.controls?.[section.id] ?? section.current }} busy={busy}
              onChange={value => {
                if (busy) return;
                if (section.applyTarget.kind === "mode") { if (staged) choose({ ...staged, runtimeMode: value }); }
                else if (section.applyTarget.kind === "speed") { if (staged) choose({ ...staged, serviceTier: { id: JSON.parse(value) as string | null } }); }
                else if (staged) {
                  const controls = { ...staged.controls };
                  if (value === section.current) delete controls[section.id];
                  else controls[section.id] = value;
                  choose({ ...staged, controls });
                }
              }} />)}
            </div>
          </details>}
        </div>
      )}
      {confirming ? (
        <div className="ct-model-picker__confirm" role="group" aria-label="Confirm restart">
          <p>Switching restarts this session on {stagedLabel} and resumes it.</p>
          <div className="ct-model-picker__actions">
            <button type="button" className={FOOTER_BUTTON.ghost} onClick={() => { setConfirming(null); setStaged(currentModel ? pickerSelection(descriptor, currentModel, currentEffort, currentServiceTier, currentRuntimeMode) : null); }}>
              Keep current
            </button>
            <button type="button" className={FOOTER_BUTTON.primary} disabled={busy} onClick={() => apply(confirming, restartFallback)}>
              Restart and switch
            </button>
          </div>
        </div>
      ) : !immediate && (
        <div className="ct-model-picker__footer">
          {gate.timing !== "next_turn" && <p className="ct-model-picker__note">{gate.note}</p>}
          <div className="ct-model-picker__actions">
            <button type="button" className={FOOTER_BUTTON.ghost} onClick={onClose}>Cancel</button>
            <button type="button" className={FOOTER_BUTTON.primary} disabled={busy || selectionPlan.action === "none"} onClick={() => commit()}>Apply</button>
          </div>
        </div>
      )}
      {failure?.busy && <p className="ct-model-picker__note" role="status">{failure.message}</p>}
      {error && (
        <div className="ct-model-picker__recovery">
          <InlineErrorNotice error={error} operation="changing the agent model" blocking />
          {gate.timing === "live_command" && !confirming && staged && (
            <button type="button" className={FOOTER_BUTTON.ghost} disabled={busy}
              onClick={() => { setRestartFallback(true); setConfirming(staged); }}>
              Restart and resume instead
            </button>
          )}
        </div>
      )}
    </div>
    </AnchoredPopover>
  );
}
