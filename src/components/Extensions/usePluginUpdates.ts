import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { runPluginSnapshotAction } from "../../lib/pluginSnapshotStore";
import { pluginActionPayload } from "./pluginActions";
import type { CatalogEntry } from "./pluginCatalog";
import {
  extractRawPluginError,
  plainPluginErrorReason,
  updatablePlugins,
  type PluginUpdateCheckState,
  type PluginUpdateFailure,
} from "./pluginUpdatesModel";

const NON_PLUGIN_SOURCES = new Set(["app", "frontend", "discovery"]);

interface UpdatePanelSync {
  snapshot?: { errors?: Record<string, string> };
  refresh?: (force?: boolean) => Promise<unknown>;
}

async function syncUpdatePanel(updatePanel: UpdatePanelSync | null | undefined): Promise<void> {
  if (!updatePanel?.refresh) return;
  const errors = updatePanel.snapshot?.errors ?? {};
  const hasChannelError = Object.keys(errors).some((key) => !NON_PLUGIN_SOURCES.has(key));
  await updatePanel.refresh(hasChannelError).catch(() => undefined);
}

export function usePluginUpdates({
  catalog,
  storePeerId,
  updatePanel,
  setBusy,
  clearLocalError,
}: {
  catalog: readonly CatalogEntry[];
  storePeerId: string | null;
  updatePanel: UpdatePanelSync | null;
  setBusy: (key: string | null) => void;
  clearLocalError: () => void;
}) {
  const [state, setState] = useState<PluginUpdateCheckState>({ phase: "idle" });
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const runIdRef = useRef(0);
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const updatePanelRef = useRef(updatePanel);
  updatePanelRef.current = updatePanel;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    runIdRef.current += 1;
    if (inFlightRef.current) {
      inFlightRef.current = false;
      setBusy(null);
    }
    setState({ phase: "idle" });
  }, [setBusy, storePeerId]);

  const updatable = useMemo(() => updatablePlugins(catalog), [catalog]);

  const checkForUpdates = useCallback(async () => {
    if (inFlightRef.current) return;
    const runId = ++runIdRef.current;
    inFlightRef.current = true;
    clearLocalError();
    setBusy("refresh-channel");
    setState({ phase: "checking" });
    try {
      await runPluginSnapshotAction({ kind: "refresh-channel" });
      await syncUpdatePanel(updatePanelRef.current);
      if (mountedRef.current && runIdRef.current === runId) {
        setState({ phase: "checked" });
      }
    } catch (error) {
      if (mountedRef.current && runIdRef.current === runId) {
        setState({ phase: "check_error", error });
      }
    } finally {
      if (runIdRef.current === runId) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setBusy(null);
        }
      }
    }
  }, [clearLocalError, setBusy]);

  const updateAll = useCallback(async () => {
    if (inFlightRef.current) return;
    const targets = updatablePlugins(catalogRef.current);
    if (targets.length === 0) {
      setState({ phase: "checked" });
      return;
    }
    const runId = ++runIdRef.current;
    inFlightRef.current = true;
    clearLocalError();
    let succeeded = 0;
    const failures: PluginUpdateFailure[] = [];

    try {
      for (let index = 0; index < targets.length; index += 1) {
        const entry = targets[index];
        if (!mountedRef.current || runIdRef.current !== runId) return;
        setState({
          phase: "updating",
          total: targets.length,
          completed: index,
          current: { id: entry.id, displayName: entry.displayName, entry },
          failures: [...failures],
        });
        setBusy(`update:${entry.id}`);
        try {
          await runPluginSnapshotAction(pluginActionPayload("update", entry));
          succeeded += 1;
        } catch (error) {
          failures.push({
            id: entry.id,
            displayName: entry.displayName,
            reason: plainPluginErrorReason(error, "updating {name}", "Update failed.", { name: entry.displayName }),
            raw: extractRawPluginError(error),
          });
        }
      }
      await syncUpdatePanel(updatePanelRef.current);
      if (mountedRef.current && runIdRef.current === runId) {
        setState({ phase: "updated", total: targets.length, succeeded, failures });
      }
    } finally {
      if (runIdRef.current === runId) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setBusy(null);
        }
      }
    }
  }, [clearLocalError, setBusy]);

  const dismiss = useCallback(() => {
    setState((current) =>
      current.phase === "checking" || current.phase === "updating" ? current : { phase: "idle" },
    );
  }, []);

  const clearCheckError = useCallback(() => {
    setState((current) => (current.phase === "check_error" ? { phase: "idle" } : current));
  }, []);

  return {
    state,
    updatable,
    checking: state.phase === "checking",
    updating: state.phase === "updating",
    checkForUpdates,
    updateAll,
    dismiss,
    clearCheckError,
  };
}
