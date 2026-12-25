import type { ReactNode } from "react";
import type { ProviderDescriptor } from "../../lib/types";
import { AgentIcon } from "../AgentIcon";
import { ListChecks, Workflow } from "lucide-react";
import { DropdownSelect, TOUCH_SELECT_HEIGHT, type DropdownSelectOption } from "../shared/DropdownMenu";
import { pickerModelGroups } from "../Terminal/statusLinePickerModel";
import { launchModel, reasoningEffortsForModel, resolveEffort, withHarnessDefault } from "../../lib/newSessionChoice";
import { RoleModelButton } from "./RoleModelButton";
import { t } from "../../i18n";

/** A 70+ model catalog scrolls inside this bound instead of spilling down the
 *  viewport; the section headers keep it navigable. */
const MODEL_MENU_MAX_HEIGHT = 320;

export interface OrchestrationPairValues {
  orchestratorProviderId: string;
  orchestratorModelId: string;
  orchestratorEffortId?: string;
  plannerProviderId: string;
  plannerModelId: string;
  plannerEffortId?: string;
}

interface RoleRowProps {
  accountSlot?: ReactNode;
  unavailableModels?: readonly string[];
  modelControls?: boolean;
  /** One row: harness, then a model · effort pill that opens the unified model picker. */
  compact?: boolean;
  /** Replaces the label line, e.g. a role name with a muted slot. */
  heading?: ReactNode;
  /** Takes the model's place beside the provider pill, e.g. an ACP profile pill. */
  modelSlot?: ReactNode;
  details?: ReactNode;
  label: string;
  /** Shown while no provider is picked, such as a package decision; the model picker waits for a provider. */
  providerPlaceholder?: string;
  providers: ProviderDescriptor[];
  providerId: string;
  modelId: string;
  effortId?: string;
  disabledProviderIds?: ReadonlySet<string>;
  onProviderChange: (id: string) => void;
  onModelChange: (id: string) => void;
  /** Called only when the selected model has reasoning efforts. */
  onEffortChange?: (id: string) => void;
  /** The compact pill commits model and effort together. */
  onSelectionChange?: (modelId: string, effortId?: string) => void;
  /** Distinct testids for the picker's two role rows (task_234c14f0) — the
   *  shared per-label testid on the row wrapper isn't specific enough for
   *  Playwright to target the orchestrator vs. planner select independently. */
  providerTestId?: string;
  modelTestId?: string;
  effortTestId?: string;
  /** When set, a not-installed provider offers a one-click "Install" that
   *  opens the provider's installer in a terminal tab. */
  onInstallProvider?: (providerId: string) => void;
  /** Locks every control, e.g. while a harness switch is in flight. */
  disabled?: boolean;
  /** Ties the provider control to a sentence that explains its current refusal. */
  providerDescribedBy?: string;
  showCurrentModel?: boolean;
  showEffortLabel?: boolean;
  /** Offers "Default", which starts the harness without a model. */
  harnessDefault?: boolean;
}

export function OrchestrationRoleRow({
  accountSlot,
  unavailableModels,
  modelControls = true,
  compact = false,
  harnessDefault = false,
  heading,
  modelSlot,
  details,
  label,
  providerPlaceholder,
  providers,
  providerId,
  modelId,
  effortId,
  disabledProviderIds,
  onProviderChange,
  onModelChange,
  onEffortChange,
  onSelectionChange,
  providerTestId,
  modelTestId,
  effortTestId,
  onInstallProvider,
  disabled = false,
  providerDescribedBy,
  showCurrentModel,
  showEffortLabel,
}: RoleRowProps) {
  const listed = providers.find((p) => p.id === providerId);
  const descriptor = listed && harnessDefault ? withHarnessDefault(listed) : listed;
  const provider = descriptor && unavailableModels?.length ? {
    ...descriptor,
    available_models: descriptor.available_models.map(model => unavailableModels.includes(model.id)
      ? { ...model, available: false, availability: "unavailable" as const }
      : model),
  } : descriptor;
  const models = provider?.available_models ?? [];
  const efforts = reasoningEffortsForModel(provider, modelId);
  const providerDisabled = disabledProviderIds?.has(providerId) === true;
  const locked = disabled || providerDisabled;
  const awaitingProvider = Boolean(providerPlaceholder) && !provider;
  const providerOptions: DropdownSelectOption[] = providers.map((p) => {
    const disabled = disabledProviderIds?.has(p.id) === true;
    return {
      value: p.id,
      label: p.display_name,
      disabled,
      suffix: disabled ? ` (${t("not installed")})` : undefined,
    };
  });
  const modelOptions: DropdownSelectOption[] =
    models.length === 0
      ? [{ value: "", label: t("No models published"), disabled: true }]
      : models.map((m) => ({
        value: m.id,
        label: m.display_name,
        disabled: m.available === false || m.availability === "unavailable",
        badge: m.badge ?? undefined,
        group: m.group ?? undefined,
      }));
  const effortOptions: DropdownSelectOption[] = efforts.map((e) => ({
    value: e.id,
    label: `${e.display_name.charAt(0).toUpperCase()}${e.display_name.slice(1)}`,
  }));
  const hasModelGroups = provider && pickerModelGroups(provider, modelId, "", true).some(group => group.label);
  const pill = (compact || hasModelGroups) && modelControls && !modelSlot && !awaitingProvider;
  return (
    <div className="orchestration-role-row flex flex-col gap-1.5" data-testid={`orchestration-role-${label.toLowerCase()}`}>
      <div className="text-[11px] font-medium text-[var(--ct-muted-fg)]">{heading ?? label}</div>
      <div className="flex items-center gap-2">
        <div className="flex-1 min-w-0">
          <DropdownSelect
            className={accountSlot ? TOUCH_SELECT_HEIGHT : undefined}
            aria-label={t("{label} provider", { label })}
            aria-describedby={providerDescribedBy}
            disabled={disabled}
            data-testid={providerTestId}
            options={providerOptions}
            value={providerId}
            onChange={onProviderChange}
            placeholder={providerPlaceholder}
            leading={awaitingProvider ? undefined : <AgentIcon providerId={providerId} className="text-[12px] shrink-0" />}
          />
        </div>
        {modelSlot && <div className="flex-1 min-w-0">{modelSlot}</div>}
        {pill && <div className="flex-1 min-w-0">
          <RoleModelButton label={label} provider={provider} modelId={modelId} effortId={effortId} disabled={locked} testId={modelTestId} immediate={!compact}
            showCurrentModel={showCurrentModel}
            onChange={(nextModel, nextEffort) => {
              if (compact && onSelectionChange) onSelectionChange(nextModel, nextEffort);
              else onModelChange(nextModel);
            }} />
        </div>}
        {!pill && !modelSlot && modelControls && !awaitingProvider && <div className="flex-1 min-w-0">
          <DropdownSelect
            className={accountSlot ? TOUCH_SELECT_HEIGHT : undefined}
            data-testid={modelTestId}
            options={modelOptions}
            value={modelId}
            onChange={onModelChange}
            aria-label={t("{label} model", { label })}
            disabled={models.length === 0 || locked}
            menuMaxHeight={MODEL_MENU_MAX_HEIGHT}
          />
        </div>}
        {accountSlot}
      </div>
      {(!pill || !compact) && modelControls && efforts.length > 0 && onEffortChange && (
        <div className="min-w-0">
          {showEffortLabel && <div className="mb-1.5 text-[11px] font-medium text-[var(--ct-muted-fg)]">Effort</div>}
          <DropdownSelect
            className={accountSlot ? TOUCH_SELECT_HEIGHT : undefined}
            data-testid={effortTestId}
            options={effortOptions}
            value={effortId ?? ""}
            onChange={onEffortChange}
            placeholder={t("Default")}
            aria-label={t("{label} effort", { label })}
            disabled={locked}
          />
        </div>
      )}
      {details}
      {providerDisabled && (
        <div className="flex items-center gap-2 text-[10px] text-[var(--ct-muted-fg)]">
          <span>{t("{provider}'s CLI isn't installed", { provider: provider?.display_name ?? t("This provider") })}</span>
          {onInstallProvider && provider?.install_command && (
            <button
              type="button"
              data-testid={`install-provider-${providerId}`}
              disabled={disabled}
              onClick={() => onInstallProvider(providerId)}
              className="rounded border px-1.5 py-0.5 text-[10px] font-medium text-[var(--ct-accent)] hover:brightness-125"
              style={{ borderColor: "color-mix(in srgb, var(--ct-accent, #58a6ff) 40%, transparent)" }}
            >
              Install in terminal
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function OrchestrationPairForm({
  providers,
  values,
  disabledProviderIds,
  onChange,
  layout = "team",
  titleField,
  pairAffordanceTestId,
  roleTestIds,
  roleControls,
  onInstallProvider,
  extraMembers,
  compact = false,
}: {
  providers: ProviderDescriptor[];
  values: OrchestrationPairValues;
  /** Each role in one row: harness, then a model · effort pill. */
  compact?: boolean;
  /** Further roster rows after the Planner, such as the managers a template adds later. */
  extraMembers?: ReactNode;
  disabledProviderIds?: ReadonlySet<string>;
  onChange: (next: OrchestrationPairValues) => void;
  layout?: "team" | "stack";
  titleField?: ReactNode;
  pairAffordanceTestId?: string;
  roleControls?: {
    orchestrator?: Pick<RoleRowProps, "modelSlot" | "details" | "accountSlot" | "unavailableModels">;
    planner?: Pick<RoleRowProps, "modelSlot" | "details" | "accountSlot" | "unavailableModels">;
  };
  roleTestIds?: {
    orchestratorProvider?: string;
    orchestratorModel?: string;
    orchestratorEffort?: string;
    plannerProvider?: string;
    plannerModel?: string;
    plannerEffort?: string;
  };
  onInstallProvider?: (providerId: string) => void;
}) {
  const defaultEffortFor = (providerId: string, modelId: string): string | undefined => {
    const provider = providers.find((p) => p.id === providerId);
    return resolveEffort(provider, modelId);
  };
  const handleOrchestratorProviderChange = (id: string) => {
    const modelId = launchModel(providers.find((p) => p.id === id)) ?? "";
    onChange({
      ...values,
      orchestratorProviderId: id,
      orchestratorModelId: modelId,
      orchestratorEffortId: defaultEffortFor(id, modelId),
    });
  };
  const handlePlannerProviderChange = (id: string) => {
    const modelId = launchModel(providers.find((p) => p.id === id)) ?? "";
    onChange({
      ...values,
      plannerProviderId: id,
      plannerModelId: modelId,
      plannerEffortId: defaultEffortFor(id, modelId),
    });
  };

  const orchestratorRow = (
    <OrchestrationRoleRow
      label={t("Orchestrator")}
      accountSlot={roleControls?.orchestrator?.accountSlot}
      unavailableModels={roleControls?.orchestrator?.unavailableModels}
      modelSlot={roleControls?.orchestrator?.modelSlot}
      details={roleControls?.orchestrator?.details}
      modelControls={!roleControls?.orchestrator?.modelSlot}
      providers={providers}
      providerId={values.orchestratorProviderId}
      modelId={values.orchestratorModelId}
      effortId={values.orchestratorEffortId}
      disabledProviderIds={disabledProviderIds}
      onProviderChange={handleOrchestratorProviderChange}
      onModelChange={(modelId) => onChange({
        ...values,
        orchestratorModelId: modelId,
        orchestratorEffortId: resolveEffort(
          providers.find((provider) => provider.id === values.orchestratorProviderId),
          modelId,
          values.orchestratorEffortId,
        ),
      })}
      onEffortChange={(effortId) => onChange({ ...values, orchestratorEffortId: effortId })}
      compact={compact}
      harnessDefault
      onSelectionChange={(modelId, effortId) => onChange({ ...values, orchestratorModelId: modelId, orchestratorEffortId: effortId })}
      providerTestId={roleTestIds?.orchestratorProvider}
      modelTestId={roleTestIds?.orchestratorModel}
      effortTestId={roleTestIds?.orchestratorEffort}
      onInstallProvider={onInstallProvider}
    />
  );
  const plannerRow = (
    <OrchestrationRoleRow
      label={t("Planner")}
      accountSlot={roleControls?.planner?.accountSlot}
      unavailableModels={roleControls?.planner?.unavailableModels}
      modelSlot={roleControls?.planner?.modelSlot}
      details={roleControls?.planner?.details}
      modelControls={!roleControls?.planner?.modelSlot}
      providers={providers}
      providerId={values.plannerProviderId}
      modelId={values.plannerModelId}
      effortId={values.plannerEffortId}
      disabledProviderIds={disabledProviderIds}
      onProviderChange={handlePlannerProviderChange}
      onModelChange={(modelId) => onChange({
        ...values,
        plannerModelId: modelId,
        plannerEffortId: resolveEffort(
          providers.find((provider) => provider.id === values.plannerProviderId),
          modelId,
          values.plannerEffortId,
        ),
      })}
      onEffortChange={(effortId) => onChange({ ...values, plannerEffortId: effortId })}
      compact={compact}
      harnessDefault
      onSelectionChange={(modelId, effortId) => onChange({ ...values, plannerModelId: modelId, plannerEffortId: effortId })}
      providerTestId={roleTestIds?.plannerProvider}
      modelTestId={roleTestIds?.plannerModel}
      effortTestId={roleTestIds?.plannerEffort}
      onInstallProvider={onInstallProvider}
    />
  );

  if (layout === "stack") {
    return (
      <div className="flex flex-col gap-3">
        {orchestratorRow}
        {plannerRow}
        {titleField}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div
        className="team-roster"
        role="list"
        aria-label="Managers"
        data-testid={pairAffordanceTestId ?? "new-session-pair-affordance"}
      >
        <TeamRosterMember role="orchestrator" icon={<Workflow size={13} aria-hidden="true" />}>
          {orchestratorRow}
        </TeamRosterMember>
        <TeamRosterMember role="planner" icon={<ListChecks size={13} aria-hidden="true" />}>
          {plannerRow}
        </TeamRosterMember>
        {extraMembers}
      </div>
      {titleField}
    </div>
  );
}

export function TeamRosterMember({ role, icon, children }: { role: string; icon: ReactNode; children: ReactNode }) {
  return (
    <div className="team-roster-member" role="listitem" data-pair-role={role}>
      <span className="team-roster-avatar">{icon}</span>
      <div className="team-roster-body">{children}</div>
    </div>
  );
}
