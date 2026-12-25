import { invoke, listen, type UnlistenFn } from "./bridge";
import { EVENT_STREAM_LOST, EVENT_STREAM_READY } from "./eventStreamReady";
import { onResync } from "./resync";
import { classifyTabTarget } from "./remoteTabTransport";
import { onRemoteTabEventSignal } from "./remoteTabEvents";
import type { ProviderSwitchStatus } from "../components/Sidebar/tabProviderMenu";

export function providerSwitchStatusEvent(tabId: string): string {
  return classifyTabTarget(tabId).kind === "remote" ? `provider-switch-status:${tabId}` : "provider-switch-status";
}

export interface ProviderSwitchSubscription {
  ensureReady: () => Promise<void>;
  stop: () => void;
}

export function subscribeProviderSwitchStatus(
  tabId: string,
  onStatus: (status: ProviderSwitchStatus) => void,
  onReconnect?: () => void,
): ProviderSwitchSubscription {
  const statusEvent = providerSwitchStatusEvent(tabId);
  const remote = classifyTabTarget(tabId).kind === "remote";
  let active = true;
  let unlisten: UnlistenFn | null = null;
  let registering: Promise<void> | null = null;

  const ensureReady = (): Promise<void> => {
    if (!active) return Promise.reject(new Error("The provider status listener is no longer active."));
    if (unlisten) return Promise.resolve();
    if (registering) return registering;
    registering = listen<ProviderSwitchStatus>(statusEvent, ({ payload }) => {
      if (active && payload.tab_id === tabId) onStatus(payload);
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch((failure) => {
      registering = null;
      throw failure;
    });
    return registering;
  };

  const refresh = () => {
    if (active) onReconnect?.();
  };
  let stopSignals: () => void;
  if (remote) {
    stopSignals = onRemoteTabEventSignal(statusEvent, refresh);
  } else {
    window.addEventListener(EVENT_STREAM_READY, refresh);
    window.addEventListener(EVENT_STREAM_LOST, refresh);
    const stopResync = onResync(refresh);
    stopSignals = () => {
      window.removeEventListener(EVENT_STREAM_READY, refresh);
      window.removeEventListener(EVENT_STREAM_LOST, refresh);
      stopResync();
    };
  }
  void ensureReady().catch(() => undefined);

  return {
    ensureReady,
    stop: () => {
      active = false;
      unlisten?.();
      unlisten = null;
      stopSignals();
    },
  };
}

export async function fetchProviderSwitchStatus(
  tabId: string,
  operationId: string,
): Promise<ProviderSwitchStatus | null> {
  const status = await invoke<ProviderSwitchStatus | null>("provider_switch_status", {
    tabId,
    operationId,
    wait: false,
  });
  return status && status.operation_id === operationId ? { ...status, tab_id: tabId } : null;
}
