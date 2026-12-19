import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, listen, type UnlistenFn } from "../../lib/bridge";

export type PluginTrayTone =
  | "idle"
  | "active"
  | "warning"
  | "error"
  | "default"
  | "muted"
  | "ok"
  | "warn"
  | "danger"
  | "accent";

export interface PluginTrayMetric {
  label: string;
  value: string;
}

export interface PluginTrayAction {
  id: string;
  label: string;
  tone?: PluginTrayTone;
  args?: Record<string, unknown>;
  prompt?: string;
}

export interface PluginTrayItem {
  id: string;
  title: string;
  detail?: string;
  tone?: PluginTrayTone;
  actions?: PluginTrayAction[];
}

export interface PluginTraySnapshot {
  visible: boolean;
  badge?: string;
  tone?: PluginTrayTone;
  tooltip?: string;
  title?: string;
  subtitle?: string;
  metrics?: PluginTrayMetric[];
  items?: PluginTrayItem[];
  actions?: PluginTrayAction[];
}

export interface PluginTrayEntry {
  pluginId: string;
  displayName: string;
  icon?: string | null;
  iconSvg?: string | null;
  iconColor?: string | null;
  label?: string | null;
  refreshMs: number;
  snapshot: PluginTraySnapshot;
}

export interface PluginTrayResponse {
  plugins: PluginTrayEntry[];
}

const MIN_POLL_MS = 2_000;
const MAX_POLL_MS = 300_000;

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeEntries(response: PluginTrayResponse | null | undefined): PluginTrayEntry[] {
  return Array.isArray(response?.plugins) ? response.plugins : [];
}

function pollIntervalMs(entries: readonly PluginTrayEntry[]): number | null {
  if (entries.length === 0) return null;
  let interval = MAX_POLL_MS;
  for (const entry of entries) {
    if (typeof entry.refreshMs === "number" && Number.isFinite(entry.refreshMs)) {
      interval = Math.min(interval, entry.refreshMs);
    }
  }
  return Math.max(MIN_POLL_MS, Math.min(MAX_POLL_MS, interval));
}

export function usePluginTray(openPluginId: string | null, locked: boolean) {
  const [entries, setEntries] = useState<PluginTrayEntry[]>([]);
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const mounted = useRef(false);
  const inFlight = useRef(false);
  const queued = useRef(false);
  const actionBusy = useRef(false);

  const refresh = useCallback(async (manual = false) => {
    if (locked) return;
    if (inFlight.current) {
      queued.current = true;
      return;
    }
    inFlight.current = true;
    if (manual && mounted.current) setRefreshing(true);
    try {
      do {
        queued.current = false;
        const response = await invoke<PluginTrayResponse>("plugin_tray");
        if (!mounted.current) return;
        setEntries(normalizeEntries(response));
      } while (queued.current && mounted.current);
    } catch {
      // Preserve last known state on transient poll failure.
    } finally {
      inFlight.current = false;
      if (manual && mounted.current) setRefreshing(false);
    }
  }, [locked]);

  useEffect(() => {
    mounted.current = true;
    if (locked) {
      return () => {
        mounted.current = false;
      };
    }
    let cancelled = false;
    let unlisten: UnlistenFn | undefined;
    void refresh();
    void listen<{ kind: string }>("contributions-changed", ({ payload }) => {
      if (!cancelled && payload?.kind === "titlebar_tray") {
        void refresh();
      }
    }).then((release) => {
      if (cancelled) release();
      else unlisten = release;
    }).catch(() => {});

    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      mounted.current = false;
      unlisten?.();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [locked, refresh]);

  useEffect(() => {
    if (locked || !openPluginId) return;
    void refresh();
  }, [locked, openPluginId, refresh]);

  const pollMs = locked ? null : pollIntervalMs(entries);
  useEffect(() => {
    if (pollMs === null) return;
    let timer: number | undefined;
    const stop = () => { if (timer !== undefined) { window.clearInterval(timer); timer = undefined; } };
    const sync = () => {
      stop();
      if (document.visibilityState === "hidden") return;
      timer = window.setInterval(() => { void refresh(); }, pollMs);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [pollMs, refresh]);

  const runAction = useCallback(async (pluginId: string, actionId: string, itemId?: string) => {
    if (actionBusy.current) return;
    actionBusy.current = true;
    setBusyPluginId(pluginId);
    setErrors((prev) => {
      if (!(pluginId in prev)) return prev;
      const next = { ...prev };
      delete next[pluginId];
      return next;
    });
    try {
      const updated = await invoke<PluginTrayEntry>("plugin_tray_action", {
        pluginId,
        actionId,
        ...(itemId !== undefined ? { itemId } : {}),
      });
      if (!mounted.current) return;
      setEntries((prev) => {
        const index = prev.findIndex((entry) => entry.pluginId === updated.pluginId);
        if (index < 0) return [...prev, updated];
        const next = prev.slice();
        next[index] = updated;
        return next;
      });
    } catch (error) {
      if (!mounted.current) return;
      setErrors((prev) => ({ ...prev, [pluginId]: failureMessage(error) }));
    } finally {
      actionBusy.current = false;
      if (mounted.current) setBusyPluginId(null);
    }
  }, []);

  const refreshPlugin = useCallback(async (pluginId: string) => {
    if (locked || actionBusy.current) return;
    actionBusy.current = true;
    setRefreshing(true);
    setBusyPluginId(pluginId);
    setErrors((prev) => {
      if (!(pluginId in prev)) return prev;
      const next = { ...prev };
      delete next[pluginId];
      return next;
    });
    try {
      const updated = await invoke<PluginTrayEntry>("plugin_tray_action", {
        pluginId,
        actionId: "refresh",
      });
      if (mounted.current && updated && typeof updated.pluginId === "string") {
        setEntries((prev) => {
          const index = prev.findIndex((entry) => entry.pluginId === updated.pluginId);
          if (index < 0) return [...prev, updated];
          const next = prev.slice();
          next[index] = updated;
          return next;
        });
      }
    } catch {
      // Plugins without an explicit refresh action still update via the full tray poll below.
    } finally {
      actionBusy.current = false;
      if (mounted.current) setBusyPluginId(null);
    }
    await refresh(true);
  }, [locked, refresh]);

  const visibleEntries = entries.filter((entry) => entry.snapshot?.visible !== false);

  return {
    entries,
    visibleEntries,
    busyPluginId,
    refreshing,
    errors,
    refresh,
    refreshPlugin,
    runAction,
  };
}
