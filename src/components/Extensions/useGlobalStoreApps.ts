import { useCallback, useEffect, useState } from "react";
import { listen } from "../../lib/bridge";
import { peerEventRail } from "../../lib/peerEventRail";
import { webJson } from "../../lib/webApi";
import { normalizeAppPeerId, resolveWorkspaceAppsClient } from "../../lib/workspaceAppsClient";
import type { StoreAppsListResponse } from "./storeModel";

const EMPTY_RESPONSE: StoreAppsListResponse = { active: [], saved: [] };

export interface StoreAppsData {
  response: StoreAppsListResponse;
  loading: boolean;
  loaded: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

export function useGlobalStoreApps(visible: boolean, peerId?: string | null): StoreAppsData {
  const explicitPeerId = normalizeAppPeerId(peerId);
  const [response, setResponse] = useState<StoreAppsListResponse>(EMPTY_RESPONSE);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setResponse(EMPTY_RESPONSE);
    setLoaded(false);
    setError(null);
  }, [explicitPeerId]);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const data: StoreAppsListResponse = explicitPeerId
        ? await resolveWorkspaceAppsClient(explicitPeerId).list()
        : await webJson<StoreAppsListResponse>(
            "GET",
            "/api/apps",
            undefined,
            signal ? { signal } : undefined,
          );
      if (signal?.aborted) return;
      setResponse({
        active: Array.isArray(data?.active) ? data.active : [],
        saved: Array.isArray(data?.saved) ? data.saved : [],
        ...(Array.isArray(data?.available) ? { available: data.available } : {}),
        ...(data?.channel_status ? { channel_status: data.channel_status } : {}),
      });
      setError(null);
      setLoaded(true);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
      setLoaded(true);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [explicitPeerId]);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    void load(controller.signal);

    let unlisten: (() => void) | null = null;
    let disposed = false;

    if (explicitPeerId) {
      unlisten = peerEventRail.observe(explicitPeerId, (event) => {
        if (
          !disposed &&
          (event.type === "reconcile" ||
            event.type === "workspace-apps-changed" ||
            event.type === "workspace-app-updated")
        ) {
          void load(controller.signal);
        }
      });
      return () => {
        disposed = true;
        controller.abort();
        unlisten?.();
      };
    }

    void listen("workspace-apps-changed", () => {
      if (!disposed) void load();
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);

    const onMuxRefresh = () => {
      if (!disposed) void load();
    };
    window.addEventListener("codeterm-refresh-mux-state", onMuxRefresh);

    return () => {
      disposed = true;
      controller.abort();
      unlisten?.();
      window.removeEventListener("codeterm-refresh-mux-state", onMuxRefresh);
    };
  }, [explicitPeerId, visible, load]);

  const refresh = useCallback(async () => {
    await load();
  }, [load]);

  return { response, loading, loaded, error, refresh };
}
