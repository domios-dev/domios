import { EVENT_STREAM_READY } from "../../lib/eventStreamReady";
import type { DraftPersistence } from "../../lib/frontendUpdate/draftPersistence";
import { onRemotePeerOnline } from "../../lib/remoteChatStatus";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { onResync } from "../../lib/resync";
import { reconcileTrackedChatMessages } from "./chatSendStatus";
import { onChatSendMemoryReset, readHostChatSendStatuses, subscribeHostSendEvidence } from "./chatSendStore";
import {
  restoreDraftIntoPersistence,
  settleUncertainTakeBack,
  type RestoredQueuedDraft,
  type UncertainTakeBack,
} from "./composerQueueRecall";

type LiveRestorer = (draft: RestoredQueuedDraft) => void;

interface OpenTakeBack {
  pending: UncertainTakeBack;
  persistence: DraftPersistence;
  cleanup: () => void;
}

const inFlightTabs = new Set<string>();
const openByTab = new Map<string, OpenTakeBack>();
const liveRestorersByTab = new Map<string, Set<LiveRestorer>>();

onChatSendMemoryReset(() => {
  inFlightTabs.clear();
  for (const entry of openByTab.values()) entry.cleanup();
  openByTab.clear();
});

export function isTakeBackBusy(tabId: string): boolean {
  return inFlightTabs.has(tabId) || openByTab.has(tabId);
}

export function beginTakeBackInFlight(tabId: string): () => void {
  inFlightTabs.add(tabId);
  return () => { inFlightTabs.delete(tabId); };
}

export function registerLiveTakeBackRestorer(tabId: string, restore: LiveRestorer): () => void {
  let set = liveRestorersByTab.get(tabId);
  if (!set) liveRestorersByTab.set(tabId, (set = new Set()));
  set.add(restore);
  return () => {
    set!.delete(restore);
    if (set!.size === 0) liveRestorersByTab.delete(tabId);
  };
}

export function deliverRestoredTakeBack(tabId: string, persistence: DraftPersistence, draft: RestoredQueuedDraft): void {
  const restorers = liveRestorersByTab.get(tabId);
  const live = restorers ? [...restorers].pop() : undefined;
  if (live) live(draft);
  else restoreDraftIntoPersistence(persistence, tabId, draft);
}

export function parkUncertainTakeBack(pending: UncertainTakeBack, persistence: DraftPersistence): void {
  const existing = openByTab.get(pending.tabId);
  if (existing) {
    existing.cleanup();
    openByTab.delete(pending.tabId);
  }
  for (const status of readHostChatSendStatuses(pending.tabId).values()) {
    const immediate = settleUncertainTakeBack(pending, { kind: "status", status });
    if (immediate === "restore") {
      deliverRestoredTakeBack(pending.tabId, persistence, pending.draft);
      return;
    }
    if (immediate === "drop") return;
  }

  const stops: Array<() => void> = [];
  const entry: OpenTakeBack = {
    pending,
    persistence,
    cleanup: () => {
      for (const stop of stops) stop();
      stops.length = 0;
    },
  };

  stops.push(subscribeHostSendEvidence(pending.tabId, (evidence) => {
    if (openByTab.get(pending.tabId) !== entry) return;
    const resolution = settleUncertainTakeBack(entry.pending, evidence);
    if (resolution === "keep") return;
    openByTab.delete(pending.tabId);
    entry.cleanup();
    if (resolution === "restore") {
      deliverRestoredTakeBack(entry.pending.tabId, entry.persistence, entry.pending.draft);
    }
  }));

  const triggerReconcile = () => { void reconcileTrackedChatMessages(pending.tabId).catch(() => {}); };
  stops.push(onResync(triggerReconcile));
  if (typeof window !== "undefined") {
    window.addEventListener(EVENT_STREAM_READY, triggerReconcile);
    stops.push(() => window.removeEventListener(EVENT_STREAM_READY, triggerReconcile));
  }
  const remote = parseCompositeTabId(pending.tabId);
  if (remote) stops.push(onRemotePeerOnline(remote.peerId, triggerReconcile));

  openByTab.set(pending.tabId, entry);
}
