import type { ChatRevealCancelReason, ChatRevealObserver } from "../../lib/chatMessageReveal";
import { revealChatDisclosures } from "@codeterm/chat-ui";
import { flushSync } from "react-dom";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  type MutableRefObject,
  type RefObject,
} from "react";
import {
  chatViewportModeAfterScroll,
  chatNativeScrollTop,
  chatScrollTopAfterPrepend,
  getPersistedChatScrollState,
  isProgrammaticScrollWrite,
  isWritingChatScrollPosition,
  isChatViewportAtBottom,
  writeChatScrollPosition,
  setPersistedChatScrollState,
  shouldRestoreChatViewport,
  type ChatRevealAlignment,
  type ChatViewportIntent,
  type ChatViewportMode,
  type ChatViewportGeometry,
} from "./chatViewport";
import {
  captureChatContentAnchor,
  chatScrollTopForAnchor,
  type ChatContentAnchor,
} from "./chatScrollAnchor";

import { CHAT_TAIL_TOLERANCE_PX, chatScrollWriteTarget, chatUserScrollChanged, chatViewportLayoutChanged, nextChatStartSeekAction, shouldCaptureChatAnchor, shouldNotifyChatViewportChange, chatScrollLiftDecision,
  shouldRevealNewerChatRows, type ChatViewportNotice } from "./chatScrollDecisions";
import {
  chatDisclosureAnchorShift,
  clearPendingChatDisclosure,
  measureChatDisclosureAfter,
  reconcilePendingChatDisclosure,
  registerChatDisclosureHost,
  type PendingChatDisclosure,
} from "./chatDisclosureAnchor";
import { chatOverflowAnchorFor } from "./chatAnchorAuthority";
import { chatScrollDiagnostic } from "./chatScrollDiagnostic";
import { chatRevealIndex } from "./chatAnchorModel";
import { useChatScrollGesture, type ChatScrollGestureStart } from "./useChatScrollGesture";
import { chatScrollBookmark, chatScrollRestoreTarget, initialChatScrollAnchor, type ChatScrollState } from "./chatScrollMemory";
import { useChatHeldState } from "../../hooks/useChatHeldState";
import { ChatStateWriter, recordChatStateWrite } from "../../lib/chatStateJournal";
import { isChatScrollReady } from "./chatScrollReadiness";
import { journalChatNewerRevealed, journalChatViewportMode, type ChatViewportCause } from "./chatViewportJournal";
import { chatScrollDirection, chatScrollLift, resolveChatScrollDirection, setChatScrollRest } from "./chatScrollDirection";

export interface ChatOlderHistoryControl {
  hasMore: boolean;
  loading: boolean;
  stopped?: boolean;
  resume?: () => void;
  load: () => boolean | Promise<unknown> | void;
}

export interface ChatPositionCapture {
  readPosition: () => ChatScrollState | null;
  commitPosition: (state: ChatScrollState) => void;
}

export interface UseChatScrollOptions {
  scrollRef?: RefObject<HTMLDivElement | null>;
  contentRef?: RefObject<HTMLDivElement | null>;
  sessionKey: string;
  scrollMemoryKey?: string;
  initialPosition?: ChatScrollState | null;
  capturePositionRef?: MutableRefObject<ChatPositionCapture | null>;
  active: boolean;
  loading: boolean;
  messageCount: number;
  contentVersion: unknown;
  /** Changes whenever older rows arrive: above the top row, or as more members of it. */
  prependVersion: unknown;
  followTailRef?: MutableRefObject<boolean>;
  onViewportChange?: () => void;
  onModeChange?: (mode: ChatViewportMode) => void;
  /** Rows the logical window holds back below a detached reader; `onNewerEdge` renders them, true when it did. */
  newerCount?: number;
  onNewerEdge?: () => boolean;
  journalTabId?: string;
  userScrollingRef?: MutableRefObject<boolean>;
  reconcileDetachedLayout?: () => ChatViewportGeometry | null;
  applyViewportIntent?: (intent: ChatViewportIntent) => (ChatViewportGeometry & { mode: ChatViewportMode }) | null;
  readMountedAnchor?: (top?: number) => ChatContentAnchor | null;
  finishLayoutGesture?: (el: HTMLDivElement) => ChatViewportGeometry | null | void;
  /** Synchronously prepares the mounted window at the start of loaded history for instant Home navigation. */
  onJumpToTop?: (seeking?: boolean) => void;
  /** Paged older-history control so Home walks back to the true conversation start through the viewport intent path. */
  olderHistory?: ChatOlderHistoryControl;
  /** Synchronously prepares the logical and mounted window at the latest message for instant End navigation. */
  onJumpToLatest?: () => void;
}

export interface UseChatScrollResult {
  scrollRef: RefObject<HTMLDivElement | null>;
  showScrollDown: boolean;
  gestureOwned: boolean;
  scrollToBottom: () => void;
  followSend: () => void;
  /** Stops following the newest message and keeps the view where it is. */
  detach: () => void;
  handleScroll: (event: React.UIEvent<HTMLDivElement>) => void;
  handleContentLayout: () => void;
  /** Finds the exact source row; onSettled acknowledges its committed reveal, false means no rendered row. */
  revealMessage: (messageId: string, alignment?: "start" | "center", observer?: ChatRevealObserver) => boolean;
  revealElement: (element: HTMLElement, alignment: ChatRevealAlignment, observer?: ChatRevealObserver) => () => void;
  revealNeighborMessage: (messageId: string) => void;
}

export function useChatScroll({
  scrollRef: externalScrollRef,
  contentRef,
  sessionKey,
  scrollMemoryKey = sessionKey,
  initialPosition,
  capturePositionRef,
  active,
  loading,
  messageCount,
  contentVersion,
  prependVersion,
  followTailRef,
  onModeChange,
  onViewportChange,
  newerCount = 0,
  onNewerEdge,
  journalTabId,
  userScrollingRef: sharedUserScrollingRef,
  reconcileDetachedLayout,
  applyViewportIntent,
  readMountedAnchor,
  finishLayoutGesture,
  onJumpToTop,
  olderHistory,
  onJumpToLatest,
}: UseChatScrollOptions): UseChatScrollResult {
  const ownScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = externalScrollRef ?? ownScrollRef;
  const sessionKeyRef = useRef(sessionKey);
  const memoryKeyRef = useRef(scrollMemoryKey);
  const restoredKeyRef = useRef("");
  const persisted = initialPosition ?? getPersistedChatScrollState(scrollMemoryKey);
  const initial = initialChatScrollAnchor(persisted);
  const modeRef = useRef<ChatViewportMode>(initial.pinned ? "pinned" : "detached");
  const repairedRef = useRef<{ prependVersion: unknown; scrollHeight: number } | null>(null);
  const messageCountRef = useRef(messageCount);
  messageCountRef.current = messageCount;
  const prependVersionRef = useRef(prependVersion);
  prependVersionRef.current = prependVersion;
  const activeRef = useRef(active);
  activeRef.current = active;
  const wasActiveRef = useRef(active);
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const hasOlderHistory = olderHistory?.hasMore ?? false;
  const olderHistoryLoading = olderHistory?.loading ?? false;
  const olderHistoryStopped = olderHistory?.stopped ?? false;
  const olderHistoryRef = useRef({
    hasMore: hasOlderHistory,
    loading: olderHistoryLoading,
    stopped: olderHistoryStopped,
    resume: olderHistory?.resume,
    load: olderHistory?.load,
  });
  olderHistoryRef.current = {
    hasMore: hasOlderHistory,
    loading: olderHistoryLoading,
    stopped: olderHistoryStopped,
    resume: olderHistory?.resume,
    load: olderHistory?.load,
  };
  const pendingReveals = useRef(new Set<(reason: ChatRevealCancelReason) => void>());
  const latestReveal = useRef(0);
  const cancelReveals = useCallback((reason: ChatRevealCancelReason) => {
    for (const cancel of pendingReveals.current) cancel(reason);
  }, []);
  useLayoutEffect(() => {
    if (!active) cancelReveals("inactive");
    return () => cancelReveals(activeRef.current ? "cleanup" : "inactive");
  }, [active, sessionKey, cancelReveals]);
  const seekingStartRef = useRef(false);
  const seekingFocusRef = useRef(false);
  const preparingStartSeekRef = useRef(false);
  const lastSeekLoadRef = useRef<{ prependVersion: unknown; messageCount: number } | null>(null);
  const cancelStartSeek = useCallback(() => {
    seekingStartRef.current = false;
    seekingFocusRef.current = false;
    lastSeekLoadRef.current = null;
  }, []);
  const lastViewportRef = useRef<ChatViewportGeometry>({
    scrollTop: initial.top, scrollHeight: 0, clientHeight: 0,
  });
  const contentAnchorRef = useRef<ChatContentAnchor | null>(initial.anchor);
  const visibleSnapshotRef = useRef<{ key: string; state: ChatScrollState | null }>({ key: scrollMemoryKey, state: persisted });
  const lastNativeTopRef = useRef<number | null>(null);
  const notifiedViewportRef = useRef<ChatViewportNotice | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const observedRef = useRef(new Set<Element>());
  const onModeChangeRef = useRef(onModeChange);
  onModeChangeRef.current = onModeChange;
  const newerRef = useRef({ count: newerCount, reveal: onNewerEdge, tabId: journalTabId });
  newerRef.current = { count: newerCount, reveal: onNewerEdge, tabId: journalTabId };
  const suppressNewerRevealRef = useRef(false);
  const detachCauseRef = useRef<ChatViewportCause>("restore");
  // Pins, resizes and scrolls repeat the held value many times a switch.
  const [showScrollDown, setShowScrollDown] = useChatHeldState(false, ChatStateWriter.ScrollShowDown);
  const gestureEndRef = useRef<() => void>(() => {});
  const gestureStartRef = useRef<(detail?: ChatScrollGestureStart) => void>(() => {});
  const gestureReachedBottomRef = useRef<ChatViewportGeometry | null>(null);
  const instantKeyRef = useRef<(target: "top" | "bottom") => boolean>(() => false);
  const overflowAnchor = useCallback((mode: ChatViewportMode, owned: boolean) =>
    reconcileDetachedLayout ? "none" : chatOverflowAnchorFor(mode, owned), [reconcileDetachedLayout]);
  const gesture = useChatScrollGesture(scrollRef, active, sessionKey, gestureEndRef, gestureStartRef, sharedUserScrollingRef, instantKeyRef);
  const userScrollingRef = gesture.userScrolling;
  const gestureOwnedRef = useRef(gesture.owned);
  gestureOwnedRef.current = gesture.owned;
  const resetGesture = gesture.reset;
  const recordGestureScroll = gesture.recordScroll;
  const holdingView = gesture.holding;
  const heldView = gesture.held;

  if (!active && wasActiveRef.current && !loadingRef.current) {
    const el = scrollRef.current;
    if (el && el.clientHeight > 0) {
      const nativeTop = chatNativeScrollTop(el);
      const previousNativeTop = lastNativeTopRef.current ?? nativeTop;
      const motion = chatScrollLiftDecision(chatScrollLift(el, nativeTop, previousNativeTop, chatViewportLayoutChanged(lastViewportRef.current, el)), nativeTop - previousNativeTop,
        userScrollingRef.current && chatScrollDirection(el) === -1);
      const liveMode: ChatViewportMode = modeRef.current === "pinned" && motion === "detach"
        ? "detached"
        : modeRef.current;
      const anchor = liveMode === "detached"
        ? readMountedAnchor?.(el.scrollTop) ?? captureChatContentAnchor(el) ?? contentAnchorRef.current
        : null;
      modeRef.current = liveMode;
      contentAnchorRef.current = anchor;
      const state: ChatScrollState = { mode: liveMode, scrollTop: el.scrollTop, anchor };
      if (visibleSnapshotRef.current.key === memoryKeyRef.current) visibleSnapshotRef.current.state = state;
      else visibleSnapshotRef.current = { key: memoryKeyRef.current, state };
      setPersistedChatScrollState(memoryKeyRef.current, state);
    } else if (modeRef.current === "detached" && readMountedAnchor) {
      const anchor = readMountedAnchor();
      if (anchor) {
        contentAnchorRef.current = anchor;
        const state: ChatScrollState = {
          mode: "detached",
          scrollTop: visibleSnapshotRef.current.state?.scrollTop ?? lastViewportRef.current.scrollTop,
          anchor,
        };
        if (visibleSnapshotRef.current.key === memoryKeyRef.current) visibleSnapshotRef.current.state = state;
        else visibleSnapshotRef.current = { key: memoryKeyRef.current, state };
        setPersistedChatScrollState(memoryKeyRef.current, state);
      }
    }
  }
  if (sessionKeyRef.current !== sessionKey || memoryKeyRef.current !== scrollMemoryKey || (active && !wasActiveRef.current)) {
    sessionKeyRef.current = sessionKey;
    memoryKeyRef.current = scrollMemoryKey;
    const next = initialPosition ?? getPersistedChatScrollState(scrollMemoryKey);
    const initial = initialChatScrollAnchor(next);
    modeRef.current = initial.pinned ? "pinned" : "detached";
    lastViewportRef.current = { scrollTop: initial.top, scrollHeight: 0, clientHeight: 0 };
    repairedRef.current = null;
    contentAnchorRef.current = initial.anchor;
    visibleSnapshotRef.current = { key: scrollMemoryKey, state: next };
    lastNativeTopRef.current = null;
    cancelStartSeek();
  }
  wasActiveRef.current = active;
  if (followTailRef) followTailRef.current = modeRef.current === "pinned";

  const persist = useCallback((el: HTMLDivElement, captured?: ChatScrollState) => {
    if (!activeRef.current || loadingRef.current || el.clientHeight === 0) return;
    const state: ChatScrollState = captured ?? {
      mode: modeRef.current,
      scrollTop: el.scrollTop,
      anchor: modeRef.current === "detached" ? contentAnchorRef.current : null,
    };
    visibleSnapshotRef.current.state = state;
    setPersistedChatScrollState(memoryKeyRef.current, state);
  }, []);

  // A shown session reads its viewport on the first write again, whatever an earlier showing last reported.
  useLayoutEffect(() => {
    notifiedViewportRef.current = null;
  }, [active, sessionKey]);

  useLayoutEffect(() => {
    if (!active) return;
    const snapshot = visibleSnapshotRef.current;
    return () => {
      // A replacement in the same persistence scope already owns its new intent.
      if (snapshot.key === memoryKeyRef.current && snapshot !== visibleSnapshotRef.current) return;
      if (snapshot.state) setPersistedChatScrollState(snapshot.key, snapshot.state);
    };
  }, [active, sessionKey]);

  const moveViewport = useCallback((el: HTMLDivElement, intent: ChatViewportIntent): ChatViewportMode => {
    if (userScrollingRef.current) return modeRef.current;
    const before = el.scrollTop;
    const nativeTop = chatNativeScrollTop(el, before);
    if (intent.kind === "tail" && modeRef.current === "pinned" && !chatViewportLayoutChanged(lastViewportRef.current, el)
      && chatScrollLiftDecision(chatScrollLift(el, nativeTop), 0, false) === "hold") return modeRef.current;
    lastNativeTopRef.current ??= chatNativeScrollTop(el, before);
    let mode = modeRef.current;
    const placed = applyViewportIntent?.(intent);
    if (placed) {
      mode = placed.mode;
      lastViewportRef.current = placed;
    } else if (!applyViewportIntent) {
      let requested = before;
      switch (intent.kind) {
        case "tail": requested = el.scrollHeight; break;
        case "start": requested = 0; break;
        case "position": requested = intent.top; break;
        case "restore": {
          const bookmark = intent.bookmark;
          const anchored = bookmark.mode === "detached" ? chatScrollTopForAnchor(el, bookmark.anchor) : null;
          const restored = chatScrollRestoreTarget(bookmark, anchored, el.scrollHeight - el.clientHeight);
          requested = restored.mode === "pinned" ? el.scrollHeight : restored.top;
          mode = restored.mode;
          break;
        }
        case "reveal": {
          const rect = intent.element.getBoundingClientRect();
          const top = rect.top - el.getBoundingClientRect().top + before;
          requested = intent.alignment === "center" ? top - (el.clientHeight - rect.height) / 2 : top;
          if (intent.alignment === "nearest" && top >= before) requested = Math.max(before, top + rect.height - el.clientHeight);
          break;
        }
        case "disclosure": {
          const max = Math.max(0, el.scrollHeight - el.clientHeight);
          const clamped = Math.max(0, Math.min(max, intent.scrollTopBefore + intent.shift));
          if (intent.intent === "expand" && mode === "pinned" && clamped < max - CHAT_TAIL_TOLERANCE_PX) {
            mode = "detached";
          }
          requested = clamped;
          break;
        }
      }
      const target = intent.kind === "disclosure"
        ? (Math.abs(requested - before) >= 0.01 ? requested : null)
        : chatScrollWriteTarget(el, requested, false);
      if (target != null) writeChatScrollPosition(el, target);
      lastViewportRef.current = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
    }
    lastNativeTopRef.current = chatNativeScrollTop(el, lastViewportRef.current.scrollTop);
    if (mode === "pinned" && (intent.kind === "tail" || intent.kind === "restore")) setChatScrollRest(el, lastNativeTopRef.current);
    const moved = lastViewportRef.current.scrollTop !== before;
    if (moved) chatScrollDiagnostic(sessionKeyRef.current, "write", { before, after: lastViewportRef.current.scrollTop, owned: false });
    const notice = { ...lastViewportRef.current, pinned: mode === "pinned" };
    if (shouldNotifyChatViewportChange(notifiedViewportRef.current, notice, moved)) {
      notifiedViewportRef.current = notice;
      if (!applyViewportIntent) onViewportChange?.();
    }
    return mode;
  }, [applyViewportIntent, onViewportChange, userScrollingRef]);

  const setMode = useCallback((mode: ChatViewportMode, el: HTMLDivElement, cause: ChatViewportCause, captured?: ChatScrollState) => {
    const changed = modeRef.current !== mode;
    recordChatStateWrite(newerRef.current.tabId, ChatStateWriter.Mode, changed, mode === "pinned" ? 0 : 1);
    modeRef.current = mode;
    const anchoring = overflowAnchor(mode, userScrollingRef.current);
    if (el.style.overflowAnchor !== anchoring) el.style.overflowAnchor = anchoring;
    if (followTailRef) followTailRef.current = mode === "pinned";
    contentAnchorRef.current = captured ? captured.anchor ?? null : mode === "detached"
      ? readMountedAnchor?.(cause === "scroll" ? el.scrollTop : undefined)
        ?? (changed || !readMountedAnchor ? captureChatContentAnchor(el) : null)
      : null;
    if (changed) {
      chatScrollDiagnostic(sessionKeyRef.current, "mode", { mode, cause, scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight });
      if (mode === "detached") detachCauseRef.current = cause;
      journalChatViewportMode(newerRef.current.tabId, mode, cause);
      onModeChangeRef.current?.(mode);
    }
    persist(el, captured);
  }, [followTailRef, overflowAnchor, persist, readMountedAnchor, userScrollingRef]);

  useLayoutEffect(() => {
    if (!capturePositionRef) return;
    capturePositionRef.current = {
      readPosition: () => {
        const el = scrollRef.current;
        if (!el || !activeRef.current || loadingRef.current || memoryKeyRef.current !== scrollMemoryKey || el.clientHeight === 0) return null;
        const nativeTop = chatNativeScrollTop(el);
        const previousNativeTop = lastNativeTopRef.current ?? nativeTop;
        const movedUp = chatScrollLiftDecision(chatScrollLift(el, nativeTop, previousNativeTop, chatViewportLayoutChanged(lastViewportRef.current, el)), nativeTop - previousNativeTop,
          userScrollingRef.current && chatScrollDirection(el) === -1) === "detach";
        const mode = modeRef.current === "pinned" && (movedUp || (!isChatViewportAtBottom(el) && holdingView() && chatScrollDirection(el) !== 1)) ? "detached" : modeRef.current;
        return { mode, scrollTop: el.scrollTop, anchor: mode === "detached" ? captureChatContentAnchor(el) ?? contentAnchorRef.current : null };
      },
      commitPosition: state => {
        const el = scrollRef.current;
        if (el && memoryKeyRef.current === scrollMemoryKey) setMode(state.mode, el, "scroll", state);
      },
    };
  });

  gestureStartRef.current = (detail) => {
    cancelReveals("gesture");
    const el = scrollRef.current;
    clearPendingChatDisclosure(el);
    const previousNativeTop = lastNativeTopRef.current;
    const currentNativeTop = el ? chatNativeScrollTop(el) : null;
    const alreadyMovedUp = previousNativeTop != null && currentNativeTop != null && currentNativeTop < previousNativeTop;
    if (el && detail?.awayFromBottom && modeRef.current === "pinned") {
      setMode("detached", el, "scroll");
      setShowScrollDown(true);
    }
    if (detail?.awayFromBottom) gestureReachedBottomRef.current = null;
    if (detail?.detachOnly) return;
    cancelStartSeek();
    // Preserve the pre-gesture baseline when a passive compositor scroll already lowered scrollTop before the listener ran.
    if (!alreadyMovedUp) lastNativeTopRef.current = currentNativeTop;
    else lastNativeTopRef.current ??= currentNativeTop;
    gestureReachedBottomRef.current = null;
    if (el) el.style.overflowAnchor = overflowAnchor(modeRef.current, true);
    if (reconcileDetachedLayout) onViewportChange?.();
  };

  const pinToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !activeRef.current || !isChatScrollReady("pinned", loadingRef.current, messageCountRef.current) || userScrollingRef.current) return;
    cancelStartSeek();
    const wasPinned = modeRef.current === "pinned";
    moveViewport(el, { kind: "tail" });
    setMode("pinned", el, "pin");
    if (wasPinned && newerRef.current.count > 0) onModeChangeRef.current?.("pinned");
    setShowScrollDown(false);
  }, [cancelStartSeek, setMode, userScrollingRef, moveViewport]);

  const followSend = useCallback(() => {
    resetGesture();
    const el = scrollRef.current;
    if (el) setChatScrollRest(el, chatNativeScrollTop(el));
    pinToBottom();
  }, [pinToBottom, resetGesture, scrollRef]);

  const scrollToBottom = useCallback(() => {
    if (userScrollingRef.current) {
      chatScrollDiagnostic(sessionKeyRef.current, "jump_ignored_owned", { owned: true });
      return;
    }
    followSend();
  }, [followSend, userScrollingRef]);

  // A detached viewport on the bottom edge cannot produce a scroll event to reattach, so it offers the jump
  // and renders rows held back below it; a later scroll down then reaches the real bottom and re-pins.
  const updateScrollDown = useCallback((el: HTMLDivElement) => {
    setShowScrollDown(modeRef.current === "detached");
    const newer = newerRef.current;
    if (
      shouldRevealNewerChatRows({
        mode: modeRef.current,
        newerCount: newer.count,
        userScrolling: userScrollingRef.current,
        gestureOwned: gestureOwnedRef.current,
        atBottom: isChatViewportAtBottom(el),
      })
      && newer.reveal?.()
    ) {
      newer.count = 0; // until the next render reports what is still held back
      journalChatNewerRevealed(newer.tabId, detachCauseRef.current);
    }
  }, [userScrollingRef]);

  /** Keeps the row being read in place. `heightBefore` is given when older rows have just come in above. */
  const holdContentAnchor = useCallback((el: HTMLDivElement, heightBefore?: number) => {
    if (userScrollingRef.current) return;
    if (reconcileDetachedLayout) {
      const placed = reconcileDetachedLayout();
      if (placed) lastViewportRef.current = placed;
      contentAnchorRef.current = readMountedAnchor ? readMountedAnchor() : captureChatContentAnchor(el);
      persist(el);
      if (heightBefore == null) updateScrollDown(el);
      return;
    }
    const anchor = contentAnchorRef.current;
    const older = heightBefore != null;
    const unhandledUserScroll = shouldCaptureChatAnchor(lastViewportRef.current, el, userScrollingRef.current);
    const target = !anchor || unhandledUserScroll ? null : chatScrollTopForAnchor(el, anchor, older);
    if (target != null) moveViewport(el, { kind: "position", top: target });
    else if (older) moveViewport(el, { kind: "position", top: chatScrollTopAfterPrepend({ scrollHeight: heightBefore, scrollTop: el.scrollTop }, el.scrollHeight) });
    if (target == null || anchor?.below) contentAnchorRef.current = captureChatContentAnchor(el);
    if (target != null || older) persist(el);
    if (!older) updateScrollDown(el);
  }, [persist, readMountedAnchor, reconcileDetachedLayout, updateScrollDown, userScrollingRef, moveViewport]);

  const applyDisclosureAnchor = useCallback((pending: PendingChatDisclosure): boolean => {
    const el = scrollRef.current;
    if (!el || !activeRef.current || loadingRef.current || el.clientHeight === 0) return false;
    const shift = chatDisclosureAnchorShift(pending, measureChatDisclosureAfter(el, pending));
    if (shift == null) return false;
    cancelStartSeek();
    if (userScrollingRef.current) resetGesture();
    const mode = moveViewport(el, {
      kind: "disclosure",
      intent: pending.intent,
      shift,
      scrollTopBefore: pending.scrollTop,
    });
    setMode(mode, el, mode === "pinned" ? "pin" : "scroll");
    if (mode === "pinned") setShowScrollDown(false);
    else updateScrollDown(el);
    return true;
  }, [cancelStartSeek, moveViewport, resetGesture, scrollRef, setMode, updateScrollDown, userScrollingRef]);

  const handleContentLayout = useCallback(() => {
    const el = scrollRef.current;
    if (el && reconcilePendingChatDisclosure(el)) return;
    if (activeRef.current && modeRef.current === "pinned") pinToBottom();
  }, [pinToBottom, scrollRef]);

  const detach = useCallback(() => {
    const el = scrollRef.current;
    if (el && modeRef.current !== "detached") setMode("detached", el, "scroll");
  }, [setMode]);

  const handleScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    if (!active || loading || el.clientHeight === 0 || isWritingChatScrollPosition(el)) return;
    reconcilePendingChatDisclosure(el);
    const scrollTop = el.scrollTop;
    const fromHookWrite = isProgrammaticScrollWrite(el, scrollTop);
    const nativeTop = chatNativeScrollTop(el, scrollTop);
    const previousNativeTop = lastNativeTopRef.current;
    const nativeDelta = previousNativeTop == null ? 0 : nativeTop - previousNativeTop;
    const nativeMoved = nativeDelta !== 0;
    const programmaticOnly = fromHookWrite && !nativeMoved;
    const layoutChanged = chatViewportLayoutChanged(lastViewportRef.current, el);
    const direction = resolveChatScrollDirection(el, nativeDelta, layoutChanged, programmaticOnly);
    const lift = chatScrollLift(el, nativeTop, previousNativeTop ?? nativeTop, layoutChanged);
    const previous = previousNativeTop == null ? lastViewportRef.current
      : { ...lastViewportRef.current, scrollTop: scrollTop - (nativeTop - previousNativeTop) };
    lastNativeTopRef.current = nativeTop;
    if (!programmaticOnly) recordGestureScroll(previous, el, nativeDelta);
    const userScrolling = userScrollingRef.current;
    const mode = programmaticOnly
      ? modeRef.current
      : chatViewportModeAfterScroll(
        modeRef.current,
        previous,
        el,
        userScrolling,
        !userScrolling && newerRef.current.count === 0,
        nativeDelta,
        direction,
        lift,
      );
    if (mode === "pinned" && modeRef.current !== "pinned") setChatScrollRest(el, nativeTop);
    if (seekingStartRef.current && !programmaticOnly && (userScrolling || chatUserScrollChanged(previous, el))) {
      cancelStartSeek();
    }
    if (userScrolling && !programmaticOnly) {
      if (direction === 1 && nativeDelta > 0 && isChatViewportAtBottom(el)) {
        gestureReachedBottomRef.current = { scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
        setChatScrollRest(el, nativeTop);
      } else if (direction === -1 && nativeDelta < 0) {
        gestureReachedBottomRef.current = null;
      }
    }
    chatScrollDiagnostic(sessionKeyRef.current, "scroll", { fromHookWrite: programmaticOnly, userScrolling, layoutChanged, previous: lastViewportRef.current,
      modeBefore: modeRef.current, modeAfter: mode, scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight });
    if (mode === "detached" && layoutChanged && !userScrolling) {
      if (seekingStartRef.current) moveViewport(el, { kind: "start", seeking: true });
      else holdContentAnchor(el);
    }
    if (mode === "pinned" && (!programmaticOnly || layoutChanged) && !isChatViewportAtBottom(el)) {
      moveViewport(el, { kind: "tail" });
    }
    lastViewportRef.current = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
    if (programmaticOnly || (layoutChanged && !userScrolling && mode === modeRef.current) || seekingStartRef.current) {
      if (modeRef.current === "detached" && !seekingStartRef.current && readMountedAnchor) {
        contentAnchorRef.current = readMountedAnchor(el.scrollTop) ?? contentAnchorRef.current;
      }
      persist(el);
    }
    else if (!userScrolling || mode !== modeRef.current) setMode(mode, el, "scroll");
    updateScrollDown(el);
  }, [active, cancelStartSeek, loading, holdContentAnchor, persist, readMountedAnchor, recordGestureScroll, setMode, updateScrollDown, userScrollingRef, moveViewport]);

  const revealElement = useCallback((element: HTMLElement, alignment: ChatRevealAlignment, observer?: ChatRevealObserver) => {
    const el = scrollRef.current;
    if (!el?.contains(element)) { observer?.onSettled?.(false); return () => {}; }
    cancelReveals("replaced");
    const scope = sessionKeyRef.current;
    const revealId = ++latestReveal.current;
    cancelStartSeek();
    resetGesture();
    let completed = false;
    let cancelPending: ((reason: ChatRevealCancelReason) => void) | undefined;
    const finish = (available: boolean) => {
      if (completed) return;
      completed = true;
      if (cancelPending) pendingReveals.current.delete(cancelPending);
      if (!available || latestReveal.current !== revealId || scrollRef.current !== el || sessionKeyRef.current !== scope || !el.contains(element)) { observer?.onSettled?.(false); return; }
      const before = el.scrollTop;
      moveViewport(el, { kind: "reveal", element, alignment });
      if (alignment !== "nearest" || before !== lastViewportRef.current.scrollTop) {
        setMode("detached", el, "reveal");
        contentAnchorRef.current = readMountedAnchor ? readMountedAnchor() : captureChatContentAnchor(el);
        persist(el);
        updateScrollDown(el);
      }
      observer?.onSettled?.(true);
    };
    if (alignment === "nearest") { finish(true); return () => {}; }
    const cancel = revealChatDisclosures(element, finish);
    if (!completed) {
      cancelPending = (reason) => {
        if (completed) return;
        completed = true;
        cancel();
        pendingReveals.current.delete(cancelPending!);
        observer?.onCancelled?.(reason);
      };
      pendingReveals.current.add(cancelPending);
    }
    const cancelRequest = () => cancelPending?.("cleanup");
    if (!completed) observer?.onPending?.(cancelRequest);
    return cancelRequest;
  }, [cancelReveals, cancelStartSeek, moveViewport, persist, readMountedAnchor, resetGesture, scrollRef, setMode, updateScrollDown]);

  const revealMessage = useCallback((messageId: string, alignment: "start" | "center" = "start", observer?: ChatRevealObserver) => {
    const el = scrollRef.current;
    if (!el) return false;
    const owners = Array.from(el.querySelectorAll<HTMLElement>("[data-report-call-id]"));
    const directOwner = owners.find(owner => owner.dataset.reportCallId === messageId);
    if (directOwner) { revealElement(directOwner, alignment, observer); return true; }
    const rows = Array.from(el.querySelectorAll<HTMLElement>("[data-message-id]"));
    const index = chatRevealIndex(rows.map((row) => ({ id: row.dataset.messageId ?? "", sourceMessageId: row.dataset.sourceMessageId })), messageId);
    const row = rows[index];
    if (!row) return false;
    const target = owners.find(owner => owner.dataset.reportCallId === row.dataset.messageId) ?? row;
    revealElement(target, alignment, observer);
    return true;
  }, [revealElement, scrollRef]);

  const revealNeighborMessage = useCallback((messageId: string) => {
    const target = scrollRef.current?.querySelector<HTMLElement>(`[data-neighbor-message="${CSS.escape(messageId)}"]`);
    if (target) revealElement(target, "center");
  }, [revealElement, scrollRef]);

  const observeContent = useCallback((el: HTMLDivElement) => {
    const observer = observerRef.current;
    if (!observer) return;
    const observed = observedRef.current;
    const children = new Set<Element>([...Array.from(el.children), ...Array.from(el.querySelectorAll("[data-chat-window-row]"))]);
    if (contentRef?.current) children.add(contentRef.current);
    for (const child of observed) {
      if (children.has(child)) continue;
      observer.unobserve(child);
      observed.delete(child);
    }
    for (const child of children) {
      if (observed.has(child)) continue;
      observer.observe(child, { box: "border-box" });
      observed.add(child);
    }
  }, [contentRef]);

  // Geometry outside React commits reaches the writer only here: scroller box, content border box (insets) and rows.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !active) return;
    const unregisterDisclosure = registerChatDisclosureHost(el, "scroll", applyDisclosureAnchor);
    if (typeof ResizeObserver === "undefined") return unregisterDisclosure;
    const observed = observedRef.current;
    const observer = new ResizeObserver(() => {
      if (el.clientHeight === 0) return;
      if (reconcilePendingChatDisclosure(el)) return;
      // A finger holding a pinned view (longer than a tap) keeps it where it is: content arriving underneath detaches
      // the view and offers the jump, rather than snapping to the new bottom when the finger lifts. A tap still re-pins.
      if (modeRef.current === "pinned" && holdingView() && chatScrollDirection(el) !== 1 && !isChatViewportAtBottom(el)) {
        setMode("detached", el, "hold");
        updateScrollDown(el);
      } else if (modeRef.current === "pinned") pinToBottom();
      else if (seekingStartRef.current) moveViewport(el, { kind: "start", seeking: true });
      else holdContentAnchor(el);
    });
    observerRef.current = observer;
    observer.observe(el);
    observeContent(el);
    return () => {
      unregisterDisclosure();
      observer.disconnect();
      observed.clear();
      observerRef.current = null;
    };
  }, [active, applyDisclosureAnchor, holdContentAnchor, holdingView, moveViewport, observeContent, pinToBottom, sessionKey, setMode, updateScrollDown]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) observeContent(el);
  }, [contentVersion, observeContent]);

  const restoreStartFocus = useCallback((el: HTMLDivElement) => {
    if (!seekingFocusRef.current) return;
    const doc = el.ownerDocument;
    const activeElement = doc.activeElement;
    if (activeElement != null && el.contains(activeElement)) return;
    if (activeElement == null || activeElement === doc.body) el.focus({ preventScroll: true });
    else seekingFocusRef.current = false;
  }, []);

  const settleStartSeek = useCallback((el: HTMLDivElement) => {
    seekingStartRef.current = false;
    lastSeekLoadRef.current = null;
    moveViewport(el, { kind: "start" });
    contentAnchorRef.current = readMountedAnchor ? readMountedAnchor() : captureChatContentAnchor(el);
    repairedRef.current = { prependVersion: prependVersionRef.current, scrollHeight: el.scrollHeight };
    persist(el);
    updateScrollDown(el);
    restoreStartFocus(el);
    seekingFocusRef.current = false;
  }, [moveViewport, persist, readMountedAnchor, restoreStartFocus, updateScrollDown]);

  const requestOlderForStartSeek = useCallback((el: HTMLDivElement) => {
    const load = olderHistoryRef.current.load;
    if (!load) {
      settleStartSeek(el);
      return;
    }
    const currentPrependVersion = prependVersionRef.current;
    const currentMessageCount = messageCountRef.current;
    const last = lastSeekLoadRef.current;
    if (last && Object.is(last.prependVersion, currentPrependVersion) && last.messageCount === currentMessageCount) {
      settleStartSeek(el);
      return;
    }
    lastSeekLoadRef.current = { prependVersion: currentPrependVersion, messageCount: currentMessageCount };
    if (load() === false && !olderHistoryRef.current.loading) settleStartSeek(el);
  }, [settleStartSeek]);

  const repairViewport = useCallback(() => {
    const el = scrollRef.current;
    if (!active) {
      restoredKeyRef.current = "";
      lastNativeTopRef.current = null;
      repairedRef.current = null;
      cancelStartSeek();
      return;
    }
    if (!el || el.clientHeight === 0 || !isChatScrollReady(modeRef.current, loading, messageCount) || userScrollingRef.current) return;
    const anchoring = overflowAnchor(modeRef.current, false);
    if (el.style.overflowAnchor !== anchoring) el.style.overflowAnchor = anchoring;

    const repaired = repairedRef.current;
    repairedRef.current = { prependVersion, scrollHeight: el.scrollHeight };
    if (preparingStartSeekRef.current) return;
    if (shouldRestoreChatViewport(active, loading, messageCount, sessionKey, restoredKeyRef.current)) {
      restoredKeyRef.current = sessionKey;
      const mode = moveViewport(el, { kind: "restore", bookmark: chatScrollBookmark(getPersistedChatScrollState(scrollMemoryKey)) });
      setMode(mode, el, mode === "pinned" ? "pin" : "restore");
      if (mode === "pinned") setShowScrollDown(false);
      else updateScrollDown(el);
      return;
    }

    if (modeRef.current === "pinned") {
      pinToBottom();
      return;
    }
    if (seekingStartRef.current) {
      const action = nextChatStartSeekAction({
        seeking: true,
        active,
        loading,
        userScrolling: userScrollingRef.current,
        hasOlderHistory,
        olderHistoryLoading,
        olderHistoryStopped,
      });
      if (action === "wait") {
        moveViewport(el, { kind: "start", seeking: true });
        restoreStartFocus(el);
      } else if (action === "load") {
        moveViewport(el, { kind: "start", seeking: true });
        restoreStartFocus(el);
        requestOlderForStartSeek(el);
      } else if (action === "settle") {
        settleStartSeek(el);
      }
      return;
    }
    if (repaired == null || Object.is(repaired.prependVersion, prependVersion)) {
      holdContentAnchor(el);
      return;
    }
    const before = el.scrollTop;
    holdContentAnchor(el, repaired.scrollHeight);
    // Rows that came in above may have pushed newer ones out of the window; showing those again would undo the step.
    if (newerRef.current.count > 0 && el.scrollTop >= before) suppressNewerRevealRef.current = true;
  }, [
    active,
    cancelStartSeek,
    contentVersion,
    hasOlderHistory,
    holdContentAnchor,
    loading,
    messageCount,
    olderHistoryLoading,
    olderHistoryStopped,
    overflowAnchor,
    prependVersion,
    pinToBottom,
    requestOlderForStartSeek,
    restoreStartFocus,
    userScrollingRef,
    sessionKey,
    scrollMemoryKey,
    setMode,
    settleStartSeek,
    updateScrollDown,
    moveViewport,
  ]);

  const jumpToTop = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !active || loading || el.clientHeight === 0) return false;
    const older = olderHistoryRef.current;
    const shouldSeek = Boolean(older.hasMore || older.loading);
    if (!shouldSeek && el.scrollTop <= 0 && modeRef.current === "detached") return false;
    const doc = el.ownerDocument;
    const hadFocus = doc.activeElement != null && el.contains(doc.activeElement);
    resetGesture();
    restoredKeyRef.current = sessionKeyRef.current;
    seekingStartRef.current = false;
    seekingFocusRef.current = hadFocus;
    lastSeekLoadRef.current = null;
    contentAnchorRef.current = null;
    preparingStartSeekRef.current = true;
    try {
      flushSync(() => {
        onJumpToTop?.(shouldSeek);
        if (shouldSeek) older.resume?.();
        setMode("detached", el, "scroll");
        contentAnchorRef.current = null;
      });
    } finally {
      preparingStartSeekRef.current = false;
    }
    if (!shouldSeek) {
      settleStartSeek(el);
      return true;
    }
    seekingStartRef.current = true;
    moveViewport(el, { kind: "start", seeking: true });
    persist(el);
    updateScrollDown(el);
    restoreStartFocus(el);
    if (!olderHistoryRef.current.loading) requestOlderForStartSeek(el);
    return true;
  }, [
    active,
    loading,
    moveViewport,
    onJumpToTop,
    persist,
    requestOlderForStartSeek,
    resetGesture,
    restoreStartFocus,
    scrollRef,
    setMode,
    settleStartSeek,
    updateScrollDown,
  ]);

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !active || loading || el.clientHeight === 0) return false;
    if (modeRef.current === "pinned" && newerRef.current.count === 0 && isChatViewportAtBottom(el)) return false;
    const doc = el.ownerDocument;
    const hadFocus = doc.activeElement != null && el.contains(doc.activeElement);
    cancelStartSeek();
    resetGesture();
    setChatScrollRest(el, chatNativeScrollTop(el));
    flushSync(() => {
      setMode("pinned", el, "pin");
      onJumpToLatest?.();
      setShowScrollDown(false);
    });
    pinToBottom();
    if (hadFocus && !el.contains(doc.activeElement)) el.focus({ preventScroll: true });
    return true;
  }, [active, cancelStartSeek, loading, onJumpToLatest, pinToBottom, resetGesture, scrollRef, setMode]);

  instantKeyRef.current = (target) => (target === "top" ? jumpToTop() : jumpToLatest());

  gestureEndRef.current = () => {
    const el = scrollRef.current;
    const reachedBottom = gestureReachedBottomRef.current;
    gestureReachedBottomRef.current = null;
    if (el) {
      const scrollTop = el.scrollTop;
      const fromHookWrite = isProgrammaticScrollWrite(el, scrollTop);
      const nativeTop = chatNativeScrollTop(el, scrollTop);
      const previousNativeTop = lastNativeTopRef.current;
      const nativeDelta = previousNativeTop == null ? 0 : nativeTop - previousNativeTop;
      const nativeMoved = nativeDelta !== 0;
      const programmaticOnly = fromHookWrite && !nativeMoved;
      const layoutChanged = chatViewportLayoutChanged(lastViewportRef.current, el);
      const direction = resolveChatScrollDirection(el, nativeDelta, layoutChanged, programmaticOnly);
      const previous = previousNativeTop == null ? lastViewportRef.current
        : { ...lastViewportRef.current, scrollTop: scrollTop - (nativeTop - previousNativeTop) };
      const computed = programmaticOnly ? modeRef.current : chatViewportModeAfterScroll(
        modeRef.current,
        previous,
        el,
        true,
        newerRef.current.count === 0,
        nativeDelta,
        direction,
        chatScrollLift(el, nativeTop, previousNativeTop ?? nativeTop, layoutChanged),
      );
      if (computed === "pinned" && nativeDelta > 0) setChatScrollRest(el, nativeTop);
      const afterScroll = computed === "detached" && reachedBottom && direction !== -1
        && newerRef.current.count === 0 && (!chatViewportLayoutChanged(reachedBottom, el) || isChatViewportAtBottom(el))
        ? "pinned"
        : computed;
      // Released after a hold with the bottom moved away underneath: stay put and offer the jump instead of snapping.
      const mode = afterScroll === "pinned" && direction !== 1 && heldView() && !isChatViewportAtBottom(el) ? "detached" : afterScroll;
      const modeBefore = modeRef.current;
      if (followTailRef) followTailRef.current = mode === "pinned";
      const placed = finishLayoutGesture?.(el);
      if (placed) lastViewportRef.current = placed;
      lastNativeTopRef.current = chatNativeScrollTop(el, el.scrollTop);
      el.style.overflowAnchor = overflowAnchor(mode, false);
      if (mode !== modeBefore || mode === "detached" || shouldCaptureChatAnchor(previous, placed || el, true)) {
        setMode(mode, el, mode === afterScroll ? "scroll" : "hold");
      }
      if (mode === "detached") updateScrollDown(el);
    }
    repairViewport();
  };
  useLayoutEffect(repairViewport, [repairViewport]);

  // Rows held back below the window change no geometry, so their arrival — and a settled scroll landing on the
  // bottom edge — is checked here once gesture ownership has released.
  useLayoutEffect(() => {
    if (suppressNewerRevealRef.current) {
      suppressNewerRevealRef.current = false;
      return;
    }
    const el = scrollRef.current;
    if (el && active && !gesture.owned && newerCount > 0 && el.clientHeight > 0) updateScrollDown(el);
  }, [active, gesture.owned, loading, newerCount, updateScrollDown]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    // A hidden chat cannot follow; checking `active` first keeps its commits from forcing a layout.
    if (el && active && el.clientHeight > 0 && messageCount > 0
      && chatViewportLayoutChanged(lastViewportRef.current, el)) handleContentLayout();
  });

  return {
    scrollRef,
    showScrollDown,
    gestureOwned: gesture.owned,
    scrollToBottom,
    followSend,
    detach,
    handleScroll,
    handleContentLayout,
    revealMessage,
    revealElement,
    revealNeighborMessage,
  };
}
