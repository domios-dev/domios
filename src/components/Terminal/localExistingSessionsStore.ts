import { useEffect, useSyncExternalStore } from "react";
import { getAgentDescriptor } from "../../lib/agentDescriptorCache";
import { getPluginProviderMeta } from "../../lib/pluginProviderMeta";
import { setClientTabUiMode } from "../../lib/clientTabUiMode";
import { addChatSend } from "./chatSendStore";
import { sendTrackedChatMessage } from "./chatSendStatus";
import {
  fetchLocalSessionCounts,
  GENERAL_EXISTING_SESSIONS_ASK_MESSAGE,
  persistGeneralExistingSessionsDismissed,
  type LocalSessionCountTransport,
  type ProviderSessionCount,
} from "./generalExistingSessionsModel";

interface LocalSessionsSnapshot {
  counts: ProviderSessionCount[];
  loaded: boolean;
  excludeSessionId: string | null;
}

let snapshot: LocalSessionsSnapshot = { counts: [], loaded: false, excludeSessionId: null };
let inFlight: Promise<ProviderSessionCount[]> | null = null;
const countListeners = new Set<() => void>();
const dismissalListeners = new Set<() => void>();

function emitCounts() {
  for (const listener of countListeners) listener();
}

function resolveProviderDisplayName(providerId: string): string | undefined {
  return getAgentDescriptor(providerId)?.display_name ?? getPluginProviderMeta(providerId)?.displayName;
}

export function subscribeGeneralExistingSessionsDismissal(listener: () => void): () => void {
  dismissalListeners.add(listener);
  return () => {
    dismissalListeners.delete(listener);
  };
}

export function dismissGeneralExistingSessionsCard(storage?: Pick<Storage, "setItem"> | null): void {
  persistGeneralExistingSessionsDismissed(storage);
  for (const listener of dismissalListeners) listener();
}

export function refreshLocalExistingSessions(
  excludeSessionId: string | null,
  transport?: LocalSessionCountTransport,
): Promise<ProviderSessionCount[]> {
  if (inFlight && snapshot.excludeSessionId === excludeSessionId) return inFlight;
  const targetExclude = excludeSessionId ?? null;
  const run = fetchLocalSessionCounts({
    excludeSessionId: targetExclude,
    resolveLabel: resolveProviderDisplayName,
    transport,
  })
    .then((counts) => {
      snapshot = { counts, loaded: true, excludeSessionId: targetExclude };
      emitCounts();
      return counts;
    })
    .catch(() => {
      snapshot = { counts: [], loaded: true, excludeSessionId: targetExclude };
      emitCounts();
      return [];
    })
    .finally(() => {
      if (inFlight === run) inFlight = null;
    });
  inFlight = run;
  return run;
}

export function useLocalExistingSessions(
  enabled: boolean,
  excludeSessionId: string | null,
): readonly ProviderSessionCount[] {
  const current = useSyncExternalStore(
    (listener) => {
      countListeners.add(listener);
      return () => {
        countListeners.delete(listener);
      };
    },
    () => snapshot.counts,
    () => snapshot.counts,
  );

  useEffect(() => {
    if (!enabled) return;
    if (!snapshot.loaded || snapshot.excludeSessionId !== (excludeSessionId ?? null)) {
      void refreshLocalExistingSessions(excludeSessionId);
    }
  }, [enabled, excludeSessionId]);

  return current;
}

export async function bringInSessionsToGeneral(
  tabId: string,
  options: {
    storage?: Pick<Storage, "setItem"> | null;
    send?: (tabId: string, messageId: string, message: string) => Promise<unknown>;
  } = {},
): Promise<void> {
  dismissGeneralExistingSessionsCard(options.storage);
  setClientTabUiMode(tabId, "chat");
  const id = `bring-sessions-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  addChatSend(tabId, {
    id,
    correlationId: id,
    content: GENERAL_EXISTING_SESSIONS_ASK_MESSAGE,
    sentAtMs: Date.now(),
  });
  const deliver = options.send ?? sendTrackedChatMessage;
  await deliver(tabId, id, GENERAL_EXISTING_SESSIONS_ASK_MESSAGE);
}

export function resetLocalExistingSessionsStoreForTest(): void {
  snapshot = { counts: [], loaded: false, excludeSessionId: null };
  inFlight = null;
}
