import { useContext, useEffect, useLayoutEffect, useRef, type KeyboardEvent, type MutableRefObject, type RefObject } from "react";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import type { DraftPersistence } from "../../lib/frontendUpdate/draftPersistence";
import { DraftPersistenceContext } from "../../lib/usePersistentDraft";
import { changeComposerSendQueue, refreshComposerSendQueue } from "./chatSendStatus";
import { readChatSends, readComposerQueue, readHostChatSendStatuses } from "./chatSendStore";
import type { CapsuleRegistry } from "./composerCapsules";
import type { QueuedSendItem } from "./composerQueueModel";
import { withReplyMarker, type ComposerReply } from "./composerReply";
import {
  canTriggerQueuedTakeBack,
  combineDisplacedReply,
  decideQueuedTakeBack,
  decodePendingTakeBack,
  encodePendingTakeBack,
  joinPrependedDraft,
  reconstructRestoredDraft,
  restoreDraftIntoPersistence,
  takeBackScope,
  type PendingTakeBack,
  type QueuedTakeBackDecision,
  type RestoredQueuedDraft,
  type TrackedQueuedDraft,
} from "./composerQueueRecall";

const MAX_TRACKED_DRAFTS = 16;
const MAX_TRACKED_TABS = 16;
const inFlightByPersistence = new WeakMap<DraftPersistence, Set<string>>();

function inFlightTabsFor(persistence: DraftPersistence): Set<string> {
  let set = inFlightByPersistence.get(persistence);
  if (!set) {
    set = new Set();
    inFlightByPersistence.set(persistence, set);
  }
  return set;
}

export interface UseComposerQueueTakeBackOptions {
  tabId: string;
  isActive: boolean;
  queueItems?: readonly QueuedSendItem[];
  queueEditable: boolean;
  remoteOffline: boolean;
  pickerOpen: boolean;
  mentionPickerOpen: boolean;
  isComposing: () => boolean;
  empty: boolean;
  displayInput: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  readLiveText: () => string;
  setInput: (text: string) => void;
  adoptCapsules: (text: string, source: CapsuleRegistry) => string;
  adoptContentCapsules: (text: string) => string;
  addAttachments: (paths: string[]) => void;
  returnedVoiceRef: MutableRefObject<string[]>;
  replyRef: MutableRefObject<ComposerReply | null>;
  setReply: (reply: ComposerReply | null) => void;
  lastSendRef: MutableRefObject<{ text: string; at: number }>;
  onRestored: () => void;
}

export function useComposerQueueTakeBack(options: UseComposerQueueTakeBackOptions) {
  const { tabId, displayInput, textareaRef } = options;
  const persistence = useContext(DraftPersistenceContext);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const trackedByTabRef = useRef(new Map<string, Map<string, TrackedQueuedDraft>>());
  const justRestoredRef = useRef(false);
  const pendingEndCaretRef = useRef(false);

  useEffect(() => {
    justRestoredRef.current = false;
  });

  useLayoutEffect(() => {
    if (!pendingEndCaretRef.current) return;
    pendingEndCaretRef.current = false;
    const editor = textareaRef.current;
    if (editor) {
      const end = editor.value.length;
      editor.focus({ preventScroll: true });
      editor.setSelectionRange(end, end);
    }
  }, [displayInput, textareaRef]);

  function applyRestore(requestTabId: string, restored: RestoredQueuedDraft): void {
    if (!mountedRef.current || optionsRef.current.tabId !== requestTabId) {
      restoreDraftIntoPersistence(persistence, requestTabId, restored);
      return;
    }
    const live = optionsRef.current;
    const restoredText = restored.fromSentContent
      ? live.adoptContentCapsules(restored.text)
      : live.adoptCapsules(restored.text, restored.capsules);
    const replyPlan = combineDisplacedReply(restoredText, restored.reply, live.replyRef.current);
    const textWithReply = replyPlan.displacedQuoteMarker
      ? withReplyMarker(live.adoptContentCapsules(replyPlan.displacedQuoteMarker), replyPlan.text)
      : replyPlan.text;
    const liveText = live.readLiveText();
    const combined = joinPrependedDraft(textWithReply, liveText);
    if (restored.voice.length > 0) {
      live.returnedVoiceRef.current = [...new Set([...live.returnedVoiceRef.current, ...restored.voice])];
    }
    if (restored.attachments.length > 0) live.addAttachments(restored.attachments);
    if (replyPlan.reply && !live.replyRef.current) live.setReply(replyPlan.reply);
    live.lastSendRef.current = { text: "", at: 0 };
    justRestoredRef.current = true;
    pendingEndCaretRef.current = combined !== liveText;
    live.setInput(combined);
    live.onRestored();
  }

  const settlePendingTakeBack = useLatestCallback(async (requestTabId: string, pending: PendingTakeBack): Promise<void> => {
    let outcome;
    try {
      outcome = await changeComposerSendQueue(requestTabId, {
        action: "cancel",
        sendId: pending.sendId,
        correlationId: pending.correlationId,
        version: pending.version,
      });
    } catch {
      return;
    }
    if (outcome.outcome === "cancelled") {
      applyRestore(requestTabId, pending.draft);
    }
    persistence.edit(takeBackScope(requestTabId), "");
  }, []);

  useEffect(() => {
    const scope = takeBackScope(tabId);
    const inFlight = inFlightTabsFor(persistence);
    let active = true;
    void persistence.initialize().then(() => {
      if (!active || inFlight.has(tabId)) return;
      const pending = decodePendingTakeBack(persistence.records.get(scope) ?? "");
      if (!pending) return;
      inFlight.add(tabId);
      void settlePendingTakeBack(tabId, pending).finally(() => {
        inFlight.delete(tabId);
      });
    });
    return () => { active = false; };
  }, [tabId, persistence, settlePendingTakeBack]);

  const trackSend = useLatestCallback((correlationId: string, draft: TrackedQueuedDraft) => {
    const scope = optionsRef.current.tabId;
    const byTab = trackedByTabRef.current;
    let map = byTab.get(scope);
    if (!map) {
      map = new Map();
      byTab.set(scope, map);
      while (byTab.size > MAX_TRACKED_TABS) {
        const oldestTab = byTab.keys().next().value;
        if (oldestTab === undefined) break;
        byTab.delete(oldestTab);
      }
    }
    map.delete(correlationId);
    map.set(correlationId, draft);
    while (map.size > MAX_TRACKED_DRAFTS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }, []);

  const trackReady = useLatestCallback((correlationId: string, text: string, capsules: CapsuleRegistry) => {
    const entry = trackedByTabRef.current.get(optionsRef.current.tabId)?.get(correlationId);
    if (entry) {
      entry.text = text;
      entry.capsules = capsules;
    }
  }, []);

  async function runTakeBack(
    requestTabId: string,
    initialDecision: Extract<QueuedTakeBackDecision, { kind: "cancel" | "refresh_queue" }>,
  ): Promise<void> {
    let decision: QueuedTakeBackDecision = initialDecision;
    if (decision.kind === "refresh_queue") {
      const expectedTarget = {
        id: decision.send.id,
        correlationId: decision.send.correlationId,
        sendId: decision.send.status?.send_id,
      };
      let freshQueue;
      try {
        freshQueue = await refreshComposerSendQueue(requestTabId);
      } catch {
        return;
      }
      if (!mountedRef.current || optionsRef.current.tabId !== requestTabId) return;
      decision = decideQueuedTakeBack({
        queueItems: freshQueue.items,
        claimedSendIds: freshQueue.claimed,
        sends: readChatSends(requestTabId),
        hostStatuses: [...readHostChatSendStatuses(requestTabId).values()],
        queueEditable: optionsRef.current.queueEditable,
        composerEmpty: true,
        queueFresh: true,
        expectedTarget,
      }, trackedByTabRef.current.get(requestTabId));
      if (decision.kind !== "cancel") return;
    }

    const { item } = decision;
    const trackedMap = trackedByTabRef.current.get(requestTabId);
    const initialTracked = decision.send.correlationId ? trackedMap?.get(decision.send.correlationId) : undefined;
    const preCancelDraft = reconstructRestoredDraft(decision.send, initialTracked);
    const pendingScope = takeBackScope(requestTabId);
    persistence.edit(pendingScope, encodePendingTakeBack({
      sendId: item.sendId,
      correlationId: item.correlationId,
      version: item.version,
      draft: preCancelDraft,
    }));
    await persistence.flush().catch(() => {});

    let outcome;
    try {
      outcome = await changeComposerSendQueue(requestTabId, {
        action: "cancel",
        sendId: item.sendId,
        correlationId: item.correlationId,
        version: item.version,
      });
    } catch {
      return;
    }
    if (outcome.outcome !== "cancelled") {
      persistence.edit(pendingScope, "");
      return;
    }

    const latestSend = readChatSends(requestTabId).find(send =>
      send.id === decision.send.id
      || send.correlationId === item.correlationId
      || send.status?.send_id === item.sendId,
    ) ?? decision.send;
    const tracked = latestSend.correlationId ? trackedMap?.get(latestSend.correlationId) : undefined;
    const restored = reconstructRestoredDraft(latestSend, tracked);
    if (latestSend.correlationId) trackedMap?.delete(latestSend.correlationId);

    applyRestore(requestTabId, restored);
    persistence.edit(pendingScope, "");
  }

  const handleArrowUp = useLatestCallback((event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const live = optionsRef.current;
    const requestTabId = live.tabId;
    const gate = {
      composerActive: live.isActive,
      queueEditable: live.queueEditable,
      composerEmpty: !justRestoredRef.current && live.empty
        && live.readLiveText().length === 0 && event.currentTarget.value.length === 0,
      pickerOpen: live.pickerOpen,
      mentionPickerOpen: live.mentionPickerOpen,
      composing: live.isComposing(),
      hasModifier: event.shiftKey || event.ctrlKey || event.metaKey || event.altKey,
      repeat: event.repeat,
      remoteOffline: live.remoteOffline,
    };
    if (!canTriggerQueuedTakeBack(gate)) return false;
    const inFlight = inFlightTabsFor(persistence);
    if (inFlight.has(requestTabId)) {
      event.preventDefault();
      return true;
    }
    const storedQueue = readComposerQueue(requestTabId);
    const initialDecision = decideQueuedTakeBack({
      queueItems: live.queueItems ?? storedQueue.items,
      claimedSendIds: storedQueue.claimed,
      sends: readChatSends(requestTabId),
      hostStatuses: [...readHostChatSendStatuses(requestTabId).values()],
      queueEditable: live.queueEditable,
      composerEmpty: true,
    }, trackedByTabRef.current.get(requestTabId));

    if (initialDecision.kind === "none") return false;

    event.preventDefault();
    inFlight.add(requestTabId);
    void runTakeBack(requestTabId, initialDecision).finally(() => {
      inFlight.delete(requestTabId);
    });
    return true;
  }, []);

  return { trackSend, trackReady, handleArrowUp };
}
