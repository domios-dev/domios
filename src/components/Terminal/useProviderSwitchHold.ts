import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { NormalizedChatMessage as ChatMessage, TranscriptAuthority } from "@codeterm/chat-core";
import { listen, type UnlistenFn } from "../../lib/bridge";
import { EVENT_STREAM_LOST } from "../../lib/eventStreamReady";
import { onResync } from "../../lib/resync";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import type { Tab } from "../../lib/types";
import type { ChatAttachmentState } from "./chatSessionAuthority";

export interface SwitchHandoffState {
  active: boolean;
  sourceSessionId: string | null;
  archiveCount: number;
  lastBoundary?: string | null;
}

interface HeldSwitchWindow<E extends { msg: ChatMessage }> {
  tabId: string;
  sourceSessionId: string;
  sourceNonce: string | null;
  sourceArchiveCount: number;
  targetNonce: string | null;
  resetToken: number;
  sessionKey: string;
  allMessages: ChatMessage[];
  enrichedMessages: E[];
}

interface SwitchStatusEvent {
  tab_id?: string;
  operation_id?: string;
  phase?: string;
}

const MAX_ENDED_OPS = 128;
const runningByTab = new Map<string, string>();
const endedOps = new Set<string>();
const tabSubscribers = new Map<string, Set<() => void>>();
let activeSubscribers = 0;
let stopBridge: (() => void) | null = null;
let bridgeGeneration = 0;

function notifyTab(tabId: string) {
  const subs = tabSubscribers.get(tabId);
  if (subs) for (const fn of subs) fn();
}

function clearAllRunning() {
  if (runningByTab.size === 0) return;
  const affected = [...runningByTab.keys()];
  runningByTab.clear();
  for (const tabId of affected) notifyTab(tabId);
}

function applySwitchStatus(payload: SwitchStatusEvent | null | undefined) {
  if (!payload || typeof payload.tab_id !== "string" || typeof payload.operation_id !== "string") return;
  if (parseCompositeTabId(payload.tab_id) !== null) return;
  const { tab_id: tabId, operation_id: op, phase } = payload;
  if (phase === "running") {
    if (endedOps.has(op) || runningByTab.get(tabId) === op) return;
    runningByTab.set(tabId, op);
    notifyTab(tabId);
    return;
  }
  if (phase === "failed" || phase === "cancelled" || phase === "completed") {
    if (!endedOps.has(op)) {
      if (endedOps.size >= MAX_ENDED_OPS) {
        const oldest = endedOps.values().next();
        if (!oldest.done) endedOps.delete(oldest.value);
      }
      endedOps.add(op);
    }
    if (runningByTab.get(tabId) === op) {
      runningByTab.delete(tabId);
      notifyTab(tabId);
    }
  }
}

function ensureLocalSwitchListener() {
  if (stopBridge) return;
  const gen = ++bridgeGeneration;
  let unlisten: UnlistenFn | null = null;
  let tornDown = false;
  const onLost = () => clearAllRunning();
  if (typeof window !== "undefined") window.addEventListener(EVENT_STREAM_LOST, onLost);
  const stopResync = onResync(onLost);
  void listen<SwitchStatusEvent>("provider-switch-status", ({ payload }) => {
    if (!tornDown && bridgeGeneration === gen) applySwitchStatus(payload);
  }).then((fn) => {
    if (tornDown || bridgeGeneration !== gen) fn();
    else unlisten = fn;
  }).catch(() => {});
  stopBridge = () => {
    tornDown = true;
    bridgeGeneration += 1;
    if (typeof window !== "undefined") window.removeEventListener(EVENT_STREAM_LOST, onLost);
    stopResync();
    unlisten?.();
    unlisten = null;
    stopBridge = null;
    runningByTab.clear();
    endedOps.clear();
  };
}

function subscribeLocalSwitch(tabId: string | null, onStoreChange: () => void): () => void {
  if (!tabId) return () => {};
  let subs = tabSubscribers.get(tabId);
  if (!subs) {
    subs = new Set();
    tabSubscribers.set(tabId, subs);
  }
  subs.add(onStoreChange);
  activeSubscribers += 1;
  ensureLocalSwitchListener();
  return () => {
    subs!.delete(onStoreChange);
    if (subs!.size === 0) {
      tabSubscribers.delete(tabId);
      runningByTab.delete(tabId);
    }
    activeSubscribers = Math.max(0, activeSubscribers - 1);
    if (activeSubscribers === 0) stopBridge?.();
  };
}

function getLocalSwitchOp(tabId: string | null): string | null {
  return tabId ? (runningByTab.get(tabId) ?? null) : null;
}

export function switchHandoffForTab(
  tab: Pick<Tab, "agent_booting" | "context_epoch_archives"> | null | undefined,
): SwitchHandoffState {
  const archives = tab?.context_epoch_archives;
  const last = archives?.[archives.length - 1];
  const active = Boolean(tab?.agent_booting && last?.boundary === "provider_handoff" && last.session_id);
  return {
    active,
    sourceSessionId: active ? last!.session_id : null,
    archiveCount: archives?.length ?? 0,
    lastBoundary: last?.boundary ?? null,
  };
}

function appendOptimisticSends<T>(held: T[], live: T[], msgOf: (item: T) => ChatMessage): T[] {
  if (live.length === 0) return held;
  const seen = new Set(held.map((item) => msgOf(item).id));
  const sends = live.filter((item) => {
    const msg = msgOf(item);
    return msg.type === "user" && msg.sourceSessionId == null && !seen.has(msg.id);
  });
  return sends.length > 0 ? [...held, ...sends] : held;
}

export function useProviderSwitchHold<E extends { msg: ChatMessage }>(input: {
  tabId: string; agentSessionId: string | null; windowKey: string; sessionBindingNonce: string | null | undefined;
  switchHandoff?: SwitchHandoffState | null; resetToken: number; committedRows: readonly ChatMessage[];
  allMessages: ChatMessage[]; enrichedMessages: E[]; snapshotReady: boolean; windowAuthority: TranscriptAuthority | null; attachmentState: ChatAttachmentState;
}) {
  const { tabId, agentSessionId, windowKey, sessionBindingNonce, switchHandoff, resetToken, committedRows, allMessages, enrichedMessages, snapshotReady, windowAuthority, attachmentState } = input;
  const isRemote = parseCompositeTabId(tabId) !== null;
  const localTabId = isRemote ? null : tabId;
  const subscribeSwitch = useCallback(
    (onStoreChange: () => void) => subscribeLocalSwitch(localTabId, onStoreChange),
    [localTabId],
  );
  const readSwitchOp = useCallback(() => getLocalSwitchOp(localTabId), [localTabId]);
  const runningOp = useSyncExternalStore(subscribeSwitch, readSwitchOp, () => null);
  const nonce = sessionBindingNonce ?? null;
  const heldRef = useRef<HeldSwitchWindow<E> | null>(null);
  const windowAuthorityMatches = windowAuthority != null
    && windowAuthority.sourceSessionId === agentSessionId
    && windowAuthority.sessionBindingNonce === nonce;
  const hasCurrentAuthorityRows = committedRows.length > 0 && (snapshotReady || windowAuthorityMatches);
  const attaching = !snapshotReady && attachmentState !== "failed" && attachmentState !== "awaiting_session";
  const matches = (held: HeldSwitchWindow<E> | null) => {
    if (isRemote || !held || held.tabId !== tabId || held.resetToken !== resetToken) return false;
    const contextReset = Boolean(
      switchHandoff && switchHandoff.archiveCount > held.sourceArchiveCount && switchHandoff.lastBoundary === "context_reset",
    );
    const handoffActive = Boolean(
      switchHandoff?.active && switchHandoff.sourceSessionId === held.sourceSessionId
      && switchHandoff.archiveCount > held.sourceArchiveCount,
    );
    const switchActive = (runningOp !== null && !contextReset) || handoffActive;
    return Boolean(
      switchActive
      && (nonce === held.sourceNonce || held.targetNonce === null || nonce === held.targetNonce)
      && !hasCurrentAuthorityRows && attaching,
    );
  };
  useLayoutEffect(() => {
    if (isRemote) { heldRef.current = null; return; }
    if (heldRef.current && (heldRef.current.tabId !== tabId || heldRef.current.resetToken !== resetToken)) heldRef.current = null;
    if (hasCurrentAuthorityRows && agentSessionId != null) {
      const ids = new Set(committedRows.map((row) => row.id));
      const snapEnriched = enrichedMessages.filter((entry) => ids.has(entry.msg.id));
      if (snapEnriched.length > 0) {
        heldRef.current = {
          tabId, sourceSessionId: agentSessionId, sourceNonce: nonce, sourceArchiveCount: switchHandoff?.archiveCount ?? 0,
          targetNonce: null, resetToken, sessionKey: windowKey,
          allMessages: allMessages.filter((row) => ids.has(row.id)), enrichedMessages: snapEnriched,
        };
      }
      return;
    }
    const active = heldRef.current;
    if (!matches(active)) { heldRef.current = null; return; }
    if (active && active.targetNonce === null && nonce !== null && nonce !== active.sourceNonce) {
      heldRef.current = { ...active, targetNonce: nonce };
    }
  }, [isRemote, tabId, agentSessionId, windowKey, nonce, runningOp, switchHandoff?.active, switchHandoff?.sourceSessionId, switchHandoff?.archiveCount, switchHandoff?.lastBoundary, resetToken, committedRows, hasCurrentAuthorityRows, allMessages, enrichedMessages, snapshotReady, attachmentState]);

  const held = heldRef.current;
  if (!matches(held) || !held) {
    return { allMessages, enrichedMessages, holdingSwitchWindow: false, deferAttach: false, displaySessionKey: windowKey };
  }
  return {
    allMessages: appendOptimisticSends(held.allMessages, allMessages, (row) => row),
    enrichedMessages: appendOptimisticSends(held.enrichedMessages, enrichedMessages, (entry) => entry.msg),
    holdingSwitchWindow: true,
    deferAttach: runningOp !== null && agentSessionId == null && nonce == null,
    displaySessionKey: held.sessionKey,
  };
}
