import type { ErrorOperation } from "../../lib/errorOperations";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import type { Tab } from "../../lib/types";
import { isProviderSelectable } from "../../lib/providerAvailability";
import { launchProviderInstaller } from "../../lib/providerInstall";
import { useProviderSwitch } from "./useProviderSwitch";
import { HarnessPicker } from "./HarnessPicker";
import { usePickerNavigation } from "../AgentPicker/pickerNavigation";
import { Button } from "../shared/Button";
import { SELECT_TRIGGER } from "../shared/DropdownMenu";
import { FormDialog } from "../shared/FormDialog";
import { BusySpinner } from "../shared/BusyState";
import { describeError } from "../../lib/describeError";
import { withHarnessDefault } from "../../lib/newSessionChoice";
import { providerSwitchStatusView } from "./providerSwitchStatusModel";
import { usePtyStartupPromptState } from "../../lib/ptyStartupPromptStore";
import { getLocale, t } from "../../i18n";

export function ProviderSwitchDialog({ tab, initialProviderId, onClose }: { tab: Tab; initialProviderId: string; onClose(): void }) {
  const ptyPrompt = usePtyStartupPromptState(tab.id);
  const titleId = useId();
  const descriptionId = useId();
  const errorId = useId();
  const { providers, providerId, setProviderId, provider, sameHarness, selectedModel, setModel, model, setEffort, effort, resumeSessionId, setResumeSessionId, sessions, sessionsLoading, sessionsError, profileSelection, profileSupported,
    phase, error, statusUncertainty, retryAfterSeconds, switchStatus, submittedTarget, ready, activity, submit, stopObserving } = useProviderSwitch(tab, initialProviderId);
  const navigation = usePickerNavigation();
  const [installError, setInstallError] = useState<string | null>(null);
  const locked = phase !== "choosing";
  // Same order as Start a session: launch-profile providers follow the direct ones.
  const ordered = [...providers.filter((candidate) => !candidate.agent_runtime?.launchProfiles), ...providers.filter((candidate) => candidate.agent_runtime?.launchProfiles)];
  const describeVisit = (visit: typeof sessions[number]) => {
    const time = visit.last_used_ms ? new Date(visit.last_used_ms).toLocaleString(getLocale()) : undefined;
    const ambiguous = sessions.some((other) => other !== visit && other.model === visit.model && other.last_used_ms === visit.last_used_ms);
    return [ambiguous ? visit.session_name || visit.session_id : undefined, visit.model, time].filter(Boolean).join(" · ") || visit.session_id;
  };
  const unavailableIds = useMemo(() => new Set(providers.filter((candidate) => !isProviderSelectable(candidate)).map((candidate) => candidate.id)), [providers]);
  const switchingTarget = phase === "switching" ? submittedTarget : null;
  const visibleProvider = switchingTarget?.provider ?? provider;
  const freeModel = visibleProvider && visibleProvider.available_models.length === 0
    ? <input aria-label="Agent model" placeholder="Model (optional)" className={SELECT_TRIGGER} value={(switchingTarget ? switchingTarget.model : selectedModel) ?? ""} disabled={locked}
      onChange={(event) => setModel(event.target.value || undefined)} />
    : undefined;
  function closeDialog() {
    stopObserving();
    onClose();
  }
  useEffect(() => {
    if (phase === "complete") {
      stopObserving();
      onClose();
    }
  }, [phase, onClose, stopObserving]);
  async function install(id: string) {
    setInstallError(null);
    try {
      const launch = await launchProviderInstaller(id);
      closeDialog();
      const workspaceId = launch.workspace_id ?? tab.workspace_id;
      if (workspaceId) await navigation.show({ workspaceId, tabId: launch.tab_id });
    } catch (failure) { setInstallError(failure instanceof Error ? failure.message : String(failure)); }
  }
  const tabName = tab.title || t("This tab");
  const target = phase === "choosing" || phase === "waiting" ? null : submittedTarget;
  const targetName = target?.provider.display_name ?? visibleProvider?.display_name ?? t("the new provider");
  const modelName = target?.provider.available_models.find((entry) => entry.id === target.model)?.display_name;
  // After a harness switch the tab already reports the new harness, so judge "same harness" as it was when chosen.
  const chosenSameHarness = useRef(sameHarness);
  if (phase === "choosing") chosenSameHarness.current = sameHarness;
  const statusView = chosenSameHarness.current && phase === "complete"
    ? {
        kind: "complete" as const,
        label: t("{tab} now uses {model}.", {
          tab: tabName,
          model: provider?.available_models.find((entry) => entry.id === model)?.display_name ?? model ?? t("the new model"),
        }),
      }
    : providerSwitchStatusView(switchStatus, targetName, tabName, modelName);
  // On the same harness there is nothing to switch until the model or effort differs from what runs now.
  const unchanged = sameHarness && (model ?? "") === (tab.agent_session_model ?? "") && !effort;
  const failure = phase === "complete" ? null : statusView?.kind === "failed" ? statusView.reason : error ?? installError;
  const closeLabel = phase === "switching" || phase === "complete" ? t("Close") : t("Cancel");
  if (phase === "complete") return null;
  return <FormDialog titleId={titleId} descriptionId={descriptionId} onCancel={closeDialog} onSubmit={(event) => { event.preventDefault(); if (phase === "choosing" && ready) void submit(); }} className="max-w-lg">
    <h2 id={titleId} className="font-semibold">Switch harness</h2>
    <p id={descriptionId} className="text-sm text-[var(--ct-muted-fg)]">
      {sameHarness
        ? t("{tab} keeps this session and its history; only the model changes.", { tab: tabName })
        : t("{tab} continues on another harness, using recent messages and task context. The full history stays here.", { tab: tabName })}
      {statusView?.kind === "busy" && ` ${t("You can close this dialog while the switch continues.")}`}
    </p>
    <HarnessPicker
      providers={switchingTarget ? [switchingTarget.provider] : ordered.map((entry) => entry.id === tab.agent_type || tab.role === "Worker" ? entry : withHarnessDefault(entry))}
      providerId={providerId}
      modelId={(switchingTarget ? switchingTarget.model : model) ?? ""}
      effortId={switchingTarget ? switchingTarget.effort : effort}
      currentProviderId={tab.agent_type}
      currentModelId={tab.agent_session_model}
      disabledProviderIds={switchingTarget ? undefined : unavailableIds}
      disabled={locked}
      describedBy={failure ? errorId : undefined}
      modelSlot={profileSelection.modelSlot ? undefined : freeModel}
      onProviderChange={(id) => { setInstallError(null); setProviderId(id); setModel(id === tab.agent_type ? tab.agent_session_model ?? undefined : undefined); setEffort(undefined); }}
      onModelChange={(next) => { setModel(next); setEffort(undefined); }}
      onEffortChange={setEffort}
      onInstallProvider={(id) => void install(id)}
    />
    {!sameHarness && profileSelection.modelSlot && <fieldset disabled={locked}>{profileSelection.modelSlot}{profileSelection.details}</fieldset>}
    {!sameHarness && sessions.length > 0 && <label className="text-sm">
      <span>Session</span>
      <select aria-label="Previous session" className={SELECT_TRIGGER} disabled={locked} value={resumeSessionId ?? ""} onChange={(event) => setResumeSessionId(event.target.value || undefined)}>
        <option value="">{t("Resume latest · {visit}", { visit: describeVisit(sessions[0]) })}</option>
        {sessions.slice(1).map((session) => <option key={session.session_id} value={session.session_id}>{describeVisit(session)}</option>)}
      </select>
    </label>}
    {sessionsLoading && <p role="status">Checking prior sessions…</p>}
    {!profileSupported && <p role="alert">Select this profile on the owning machine to switch this tab.</p>}
    {sessionsError && <p role="status" className="text-xs text-[var(--ct-muted-fg)]">Could not check prior sessions; switching will start a fresh session.</p>}
    {/* i18n-ignore: matched by describeError.ts and translated via KNOWN_OPERATIONS */}
    {failure && <SwitchFailure error={failure} id={errorId} providerName={provider?.display_name ?? submittedTarget?.provider.display_name} operation={error || statusView?.kind === "failed" ? "switching providers" : "starting the installer"} />}
    {statusView?.kind === "busy" && <div role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-[var(--ct-muted-fg)]">
      <span aria-hidden="true"><BusySpinner icon={LoaderCircle} size={16} /></span>
      <span>{statusView.label}</span>
    </div>}
    {statusUncertainty && <div role="alert" aria-live="assertive" className="text-sm">
      <p>The switch may have completed, but Domios could not confirm its status. Check this tab before trying again.</p>
      <p className="mt-1 text-[var(--ct-muted-fg)]">{statusUncertainty}</p>
    </div>}
    <div className="flex justify-end gap-2">
      <Button size="sm" onClick={closeDialog}>{closeLabel}</Button>
      {/* One action whatever the tab is doing: a busy tab stops its turn and switches. */}
      {phase === "choosing" && <Button size="sm" variant="primary" type={ready ? "submit" : "button"} onClick={ready ? undefined : () => void submit(true)}
        disabled={!provider || !profileSupported || !profileSelection.ready || unchanged || sessionsLoading || retryAfterSeconds !== null || (!ready && activity.launching && ptyPrompt.phase !== "startup_timeout")}>
        {retryAfterSeconds !== null ? t("Switch in {seconds} s", { seconds: retryAfterSeconds }) : t("Switch")}
      </Button>}
    </div>
  </FormDialog>;
}

function SwitchFailure({ error, id, providerName, operation }: { error: string; id: string; providerName?: string; operation: ErrorOperation }) {
  const view = describeError(error, { operation, providerName });
  const [expanded, setExpanded] = useState(false);
  const [copyState, setCopyState] = useState("");
  const detailsId = useId();
  async function copy() {
    try { await navigator.clipboard.writeText(view.raw); setCopyState(t("Copied")); }
    catch { setCopyState(t("Select the details to copy them.")); }
  }
  return <section role="status" aria-live="polite" aria-label={view.title} className="space-y-2 text-sm">
    <p id={id}>{view.title}; {view.cause ? view.cause[0].toLowerCase() + view.cause.slice(1) : t("try again.")}</p>
    <div className="flex items-center gap-3 text-xs text-[var(--ct-muted-fg)]">
      <button type="button" aria-expanded={expanded} aria-controls={detailsId} onClick={() => setExpanded(!expanded)} className="hover:text-[var(--ct-fg)]">{expanded ? t("Hide details") : t("Details")}</button>
      <button type="button" onClick={() => void copy()} className="hover:text-[var(--ct-fg)]">{copyState || t("Copy")}</button>
    </div>
    <pre id={detailsId} hidden={!expanded} tabIndex={0} className="max-h-40 select-text overflow-auto whitespace-pre-wrap break-words text-xs text-[var(--ct-muted-fg)] [overflow-wrap:anywhere]">{view.raw}</pre>
  </section>;
}

export function useProviderSwitchDialog(tab: Tab | null) {
  const [providerId, openProviderSwitch] = useState<string | null>(null);
  return {
    openProviderSwitch,
    providerSwitchDialog: tab && providerId ? <ProviderSwitchDialog tab={tab} initialProviderId={providerId} onClose={() => openProviderSwitch(null)} /> : null,
  };
}
