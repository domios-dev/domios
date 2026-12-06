import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useUpdateAvailability } from "./useUpdateAvailability";
import { appIntentFinished, appIntentSatisfied, appendUpdateFailure, targetInstalled, restoredAppIntentInterrupted, updateRunRows, availabilityIntent, hasUpdateBadge, nextUpdateStep, panelItems, readUpdateIntent, updateableItems, type UpdateIntent, type UpdateItem, UPDATE_INTENT_KEY } from "../lib/updatePanelModel";
import { acceptFrontendUpdate, setFrontendUpdateHeld, frontendUpdateOffer, subscribeFrontendUpdateOffer } from "../lib/frontendUpdate/browser";
import { runPluginSnapshotAction } from "../lib/pluginSnapshotStore";
import { appliedFrontendRelease, subscribeAppliedFrontendRelease } from "../lib/frontendUpdate/releaseNotes";
import { useUpdate } from "./useUpdate";
import { COULD_NOT_CHECK, blockingUpdateTabs, classifyUpdateFailure, classifyUpdateStatus, unavailableSourceKeys, updateCheckDetails, type UpdateFailure } from "../lib/updateStatusModel";
import { useProviderUpdateRows } from "./useProviderUpdateRows";
import { launchProviderUpdate } from "../lib/providerUpdate";
import { DEV_BUILD } from "../lib/devBuild";

function savedIntent(): UpdateIntent | null {
  return readUpdateIntent(localStorage.getItem(UPDATE_INTENT_KEY));
}

function persistIntent(intent: UpdateIntent | null): void {
  if (intent) localStorage.setItem(UPDATE_INTENT_KEY, JSON.stringify(intent));
  else localStorage.removeItem(UPDATE_INTENT_KEY);
}

function advanceProviderIntent(intent: UpdateIntent, finishedId: string): UpdateIntent | null {
  const remaining = (intent.providerIds ?? []).filter(id => id !== finishedId);
  if (!remaining.length && !intent.pluginIds.length && !intent.interfaceRequested) return null;
  return {
    ...intent,
    stage: remaining.length ? "providers" : "interface",
    providerIds: remaining.length ? remaining : undefined,
  };
}

function useUpdatePanelController() {
  const app = useUpdate();
  const providerUpdates = useProviderUpdateRows();
  const frontendRelease = useSyncExternalStore(subscribeAppliedFrontendRelease, appliedFrontendRelease, () => null);
  const { snapshot, setSnapshot, ready, refresh } = useUpdateAvailability();
  const [intent, setIntent] = useState(savedIntent);
  const restoredIntent = useRef(intent);
  const [error, setError] = useState<UpdateFailure | null>(null);
  const [history, setHistory] = useState<UpdateFailure[]>([]);
  const [starting, setStarting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<string | null>(null);
  const [runItems, setRunItems] = useState<UpdateItem[]>([]);
  const [outcomes, setOutcomes] = useState<Record<string, "completed" | "failed">>({});
  const [launchedProviderId, setLaunchedProviderId] = useState<string | null>(null);
  const running = useRef(false);
  const offer = useSyncExternalStore(subscribeFrontendUpdateOffer, frontendUpdateOffer, () => null);
  const status = classifyUpdateStatus(snapshot);
  const items = panelItems(snapshot.items, status.errors);
  const availableRows = useRef(items);
  availableRows.current = items;
  const providerRowsRef = useRef(providerUpdates.rows);
  providerRowsRef.current = providerUpdates.rows;
  const updateable = panelItems(updateableItems(snapshot.items, status.errors));
  const checkDetails = updateCheckDetails(snapshot);
  const sourcesFailed = unavailableSourceKeys(status.errors).length > 0 || providerUpdates.failed;
  const checkDetailsKey = JSON.stringify(checkDetails);
  useEffect(() => {
    if (DEV_BUILD && checkDetailsKey !== "[]") console.debug("[updates] check details", JSON.parse(checkDetailsKey));
  }, [checkDetailsKey]);

  useEffect(() => {
    if (app.installing || app.phase === "success") setHistory(previous => previous.length ? [] : previous);
  }, [app.installing, app.phase]);

  const save = useCallback((next: UpdateIntent | null) => {
    restoredIntent.current = null;
    persistIntent(next);
    setFrontendUpdateHeld(next !== null);
    setIntent(next);
  }, []);

  const hostVersion = snapshot.items.find(item => item.kind === "app")?.installed ?? app.currentVersion ?? "";
  useEffect(() => {
    if (intent && restoredIntent.current && appIntentFinished(intent, hostVersion)) save(null);
  }, [hostVersion, intent, save]);
  const restoredFailure: UpdateFailure | null = ready && intent && restoredIntent.current
    && restoredAppIntentInterrupted(intent, hostVersion, {
      observed: app.nativeStatusObserved, phase: app.phase, installing: app.installing,
    }) ? {
      message: "The previous app update is no longer active. Check again before applying it.",
      details: "A saved app update target remains uninstalled, but the native updater reports idle.",
      channelUnavailable: false,
    } : null;
  const nextStep = ready && intent && !error
    ? nextUpdateStep(intent, hostVersion, [...updateable, ...providerUpdates.rows]) : null;
  const stepKind = nextStep?.kind === "interface" && !offer ? "waitForApp" : nextStep?.kind;
  const pluginId = nextStep?.kind === "plugin" ? nextStep.id : null;
  const providerRowId = nextStep?.kind === "provider" ? nextStep.id : null;
  const pluginChannel = pluginId
    ? snapshot.items.find(item => item.kind === "plugin" && item.id === pluginId)?.channel ?? null
    : null;
  const intentKey = intent ? JSON.stringify(intent) : null;

  const recordOutcome = useCallback((id: string, outcome: "completed" | "failed") => {
    setOutcomes(previous => ({ ...previous, [id]: outcome }));
  }, []);

  useEffect(() => {
    const currentIntent = readUpdateIntent(intentKey);
    if (!currentIntent || !stepKind || stepKind === "waitForApp" || running.current) return;
    if (stepKind === "provider" && providerRowId) {
      if (launchedProviderId === providerRowId) return;
      const providerRow = providerRowsRef.current.find(row => row.id === providerRowId);
      if (!providerRow || providerRow.target.profile !== null) {
        save(advanceProviderIntent(currentIntent, providerRowId));
        return;
      }
      if (providerRow.state === "active") {
        setLaunchedProviderId(providerRowId);
        return;
      }
      if (!providerRow.canApply || providerRow.targetVersion === null) {
        save(advanceProviderIntent(currentIntent, providerRowId));
        return;
      }
      running.current = true;
      providerUpdates.markStarted?.(providerRow);
      setLaunchedProviderId(providerRowId);
      void (async () => {
        try {
          await launchProviderUpdate(providerRow.target.provider);
          void providerUpdates.refresh().catch(() => {});
        } catch (failure) {
          const reason = failure instanceof Error ? failure.message : String(failure);
          providerUpdates.markFailed?.(providerRow, reason);
          setLaunchedProviderId(null);
          save(advanceProviderIntent(currentIntent, providerRowId));
        } finally {
          running.current = false;
        }
      })();
      return;
    }
    if (stepKind === "complete" && currentIntent.stage === "app") { save(null); return; }
    running.current = true;
    const activeRow = availableRows.current.find(item => item.id === pluginId);
    setRunItems(previous => previous.length ? previous : availableRows.current);
    void (async () => {
      try {
        if (stepKind === "plugin" && pluginId) {
          await runPluginSnapshotAction({ kind: "update", pluginId });
          recordOutcome(pluginId, "completed");
          await refresh(true);
          running.current = false;
          save({ ...currentIntent, stage: "plugins", pluginIds: currentIntent.pluginIds.filter(id => id !== pluginId) });
        } else if (stepKind === "interface") {
          recordOutcome("frontend", "completed");
          save(null);
          acceptFrontendUpdate();
        } else { await refresh(true); save(null); }
      } catch (failure) {
        if (pluginId) {
          const fresh = await refresh(true).catch(() => null);
          if (fresh && activeRow && targetInstalled(activeRow, fresh.items)) {
            recordOutcome(pluginId, "completed");
            save({ ...currentIntent, stage: "plugins", pluginIds: currentIntent.pluginIds.filter(id => id !== pluginId) });
            return;
          }
        }
        if (pluginId) recordOutcome(pluginId, "failed");
        const classified = classifyUpdateFailure(failure);
        if (classified.channelUnavailable && pluginId && pluginChannel) {
          setSnapshot(previous => ({
            ...previous,
            errors: { ...previous.errors, [pluginChannel]: classified.message },
          }));
          save({ ...currentIntent, stage: "plugins", pluginIds: currentIntent.pluginIds.filter(id => id !== pluginId) });
        } else setError(classified);
      }
      finally { running.current = false; }
    })();
  }, [intentKey, stepKind, pluginId, pluginChannel, providerRowId, launchedProviderId, providerUpdates.markStarted, providerUpdates.markFailed, providerUpdates.refresh, refresh, save, recordOutcome, setSnapshot]);

  useEffect(() => {
    if (!intent || stepKind !== "provider" || !providerRowId || launchedProviderId !== providerRowId) return;
    const current = providerUpdates.rows.find(row => row.id === providerRowId);
    if (!current || current.state === "completed" || current.state === "failed") {
      setLaunchedProviderId(null);
      save(advanceProviderIntent(intent, providerRowId));
    }
  }, [intent, stepKind, providerRowId, launchedProviderId, providerUpdates.rows, save]);

  useEffect(() => {
    if (app.error && intent?.stage === "app" && !restoredIntent.current) {
      recordOutcome("app", "failed");
      save(null);
    }
  }, [app.error, intent?.stage, recordOutcome, save]);

  const anyProviderActive = providerUpdates.rows.some(row => row.state === "active");

  const updateAll = async () => {
    if (intent || running.current || app.installing || anyProviderActive) return;
    running.current = true;
    setStarting(true);
    setError(null);
    setHistory([]);
    setRunItems(items.filter(item => !item.channelError));
    setOutcomes({});
    try {
      const [fresh, freshProviders] = await Promise.all([refresh(true), providerUpdates.refresh()]);
      const freshErrors = classifyUpdateStatus(fresh).errors;
      const nextItems = updateableItems(fresh.items, freshErrors);
      const nextProviderIds = freshProviders
        .filter(row => row.canApply && row.target.profile === null && row.targetVersion !== null)
        .map(row => row.id);
      const next = availabilityIntent(nextItems, nextProviderIds);
      running.current = false;
      if (!next.appTarget && next.pluginIds.length === 0 && !(next.providerIds?.length) && !next.interfaceRequested) {
        return;
      }
      setRunItems(previous => [...previous, ...panelItems(nextItems).filter(item => !previous.some(row => row.id === item.id))]);
      save(next);
      if (next.appTarget) {
        const result = await app.applyUpdate({ failureSurface: "inline" });
        if (result?.status !== "updating") {
          if (!result) recordOutcome("app", "failed");
          if (result?.status === "up_to_date") recordOutcome("app", "completed");
          save(null);
        }
      }
    } catch (failure) { recordOutcome("app", "failed"); save(null); setError(classifyUpdateFailure(failure)); }
    finally { running.current = false; setStarting(false); }
  };

  const applyItem = async (id: string) => {
    if (intent || running.current || app.installing || anyProviderActive) return;
    const provider = providerUpdates.rows.find(item => item.id === id);
    if (provider) {
      if (!provider.canApply || provider.target.profile !== null || provider.targetVersion === null) return;
      setError(null);
      save({ appTarget: null, stage: "providers", pluginIds: [], providerIds: [provider.id], interfaceRequested: false });
      return;
    }
    const row = items.find(item => item.id === id);
    const item = snapshot.items.find(item => item.id === id);
    if (!item || row?.channelError || !hasUpdateBadge(item)) return;
    running.current = true;
    setStarting(true);
    setError(null);
    setHistory([]);
    try {
      setRunItems(panelItems([item]));
      setOutcomes({});
      save(availabilityIntent([item]));
      if (item.kind === "app") {
        const result = await app.applyUpdate({ failureSurface: "inline" });
        if (result?.status !== "updating") {
          if (!result) recordOutcome("app", "failed");
          if (result?.status === "up_to_date") recordOutcome("app", "completed");
          save(null);
        }
      }
    } catch (failure) { recordOutcome(id, "failed"); save(null); setError(classifyUpdateFailure(failure)); }
    finally { running.current = false; setStarting(false); }
  };

  const retry = async () => {
    if (checking || ((starting || intent || app.installing || anyProviderActive) && !error && !app.error && !restoredFailure)) return;
    const retirementBoundary = app.captureFailureBoundary();
    setChecking(true);
    setCheckResult(null);
    const previousFailure = error ?? (app.error ? classifyUpdateFailure(app.error) : null) ?? restoredFailure;
    if (previousFailure) setHistory(previous => appendUpdateFailure(previous, previousFailure));
    setLaunchedProviderId(null);
    providerUpdates.clearOutcomes?.();
    save(null);
    setError(null);
    try {
      const [fresh, providerRows] = await Promise.all([refresh(true), providerUpdates.refresh()]);
      const freshErrors = classifyUpdateStatus(fresh).errors;
      const available = panelItems(updateableItems(fresh.items, freshErrors));
      if (available.length) setHistory([]);
      if (app.error) await app.refresh(true, { retirementBoundary });
      setRunItems([]);
      setOutcomes({});
      const offers = available.length + providerRows.filter(row => row.state === "available" && row.canApply).length;
      setCheckResult(offers ? `Check complete: ${offers} update(s) available.`
        : unavailableSourceKeys(freshErrors).length ? COULD_NOT_CHECK : "Check complete: everything is up to date.");
    } catch (failure) {
      if (DEV_BUILD) console.debug("Update check failed", failure);
      setCheckResult(COULD_NOT_CHECK);
    }
    finally { setChecking(false); }
  };

  const activeId = stepKind === "plugin" ? pluginId : stepKind === "provider" ? providerRowId : stepKind === "interface" ? "frontend"
    : intent?.stage === "app" && !restoredFailure && !app.error && !appIntentSatisfied(intent, hostVersion) ? "app" : null;
  const providerRows = providerUpdates.rows.map(row => {
    if (row.id === activeId && row.state !== "completed" && row.state !== "failed") {
      return { ...row, state: "active" as const, canApply: false };
    }
    if (intent?.providerIds?.includes(row.id) && row.state === "available") {
      return { ...row, state: "queued" as const, canApply: false };
    }
    return row;
  });
  const rows = [...updateRunRows(runItems, items, snapshot.items, intent, activeId, restoredFailure || (restoredIntent.current && app.error) ? { ...outcomes, app: "failed" } : outcomes), ...providerRows];
  const appFailure = app.error ? classifyUpdateFailure(app.error) : null;
  const activeFailure = error ?? appFailure ?? restoredFailure;
  const failure = activeFailure?.message ?? null;
  const errorRecovery = activeFailure?.recovery ?? null;
  const errorDetails = error?.details ?? app.error ?? restoredFailure?.details;
  return {
    snapshot, items, rows, providerRows, activeId, appStaged: app.phase === "success", awaitingRetry: Boolean(intent && failure),
    appProgress: app.status === "downloading" && app.downloadTotalBytes && app.downloadTotalBytes > 0
      ? Math.min(100, Math.max(0, app.downloadedBytes / app.downloadTotalBytes * 100)) : null,
    frontendRelease, history, checking, checkResult, information: status.information, checkDetails, sourcesFailed,
    busy: starting || (!failure && intent !== null) || app.installing || anyProviderActive,
    error: failure, errorRecovery, errorDetails, blockingTabs: blockingUpdateTabs(errorDetails),
    updateAll, applyItem, retry, refresh,
    pluginHasUpdate: (id: string) => hasUpdateBadge(snapshot.items.find(item => item.kind === "plugin" && item.id === id && (!item.channel || !status.errors[item.channel]))),
  };
}

const Context = createContext<ReturnType<typeof useUpdatePanelController> | null>(null);
export function UpdatePanelProvider({ children }: { children: ReactNode }) {
  return <Context.Provider value={useUpdatePanelController()}>{children}</Context.Provider>;
}
export function useUpdatePanel() {
  const value = useContext(Context);
  if (!value) throw new Error("useUpdatePanel requires UpdatePanelProvider");
  return value;
}
export function useOptionalUpdatePanel() { return useContext(Context); }
