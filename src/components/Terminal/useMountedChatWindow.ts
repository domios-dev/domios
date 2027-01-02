import { flushSync } from "react-dom";
import { lockPendingChatImage, unlockPendingChatImage } from "@codeterm/chat-ui";
import { timelineItemAliases, type TimelineItem } from "@codeterm/chat-core";
import { DEV_BUILD } from "../../lib/devBuild";
import { chatTraceActive, chatTraceEdge, registerChatTraceProbe, traceIdentity } from "./chatGestureTraceRuntime";
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { ChatStateJournalScope, ChatStateWriter, recordChatMountedState, recordChatStateWrite } from "../../lib/chatStateJournal";
import type { ChatContentAnchor } from "./chatAnchorModel";
import { adjustChatScrollCorrection, chatNativeScrollTop, chatScrollAnchorTop, chatScrollGestureHold, getPersistedChatScrollState, isProgrammaticScrollWrite, isWritingChatScrollPosition, recordMountedScrollGeometry, setUnfoldedChatOlderDrift, writeChatScrollPosition,
  type ChatViewportGeometry, type ChatViewportIntent } from "./chatViewport";
import { CHAT_TAIL_TOLERANCE_PX, chatScrollLiftDecision } from "./chatScrollDecisions";
import { chatScrollDirection, chatScrollLift, resolveChatScrollDirection, setChatScrollRest } from "./chatScrollDirection";
import {
  chatDisclosureAnchorShift,
  measureChatDisclosureAfter,
  reconcilePendingChatDisclosure,
  registerChatDisclosureHost,
} from "./chatDisclosureAnchor";
import { chatScrollRestoreTarget, initialChatScrollAnchor, type ChatScrollState } from "./chatScrollMemory";
import {
  mountedChatWindowCoversViewport,
  mountedChatWindowCoversVisibleViewport,
  mountedChatWindowFromGeometry,
  nextChatScrollVelocity,
  sameChatRowsLayout,
  sameMountedChatWindow,
  MountedLayoutChain,
  type ChatRowsLayoutStamp,
  type ChatScrollVelocityState,
} from "./chatMountedWindow";
import { indexChatTranscript, indexedChatAnchor, type ChatTranscriptIndex } from "./chatMountedTranscript";
import { rememberChatCardKinds, syncChatCardEdges } from "./chatMountedCardEdges";
import type { MountedEnrichRange } from "./chatViewportEnrichment";
import { chatShiftAnchorAt, chatShiftAnchorsForViewport, chatSpacerAfterLayout, chatSpacerHeight, chatStableShiftAnchorAt, checkChatFoldProgress, matchChatShiftAnchor,
  chatSpacerTranslation, chatLayoutViewportTop, type ChatPendingFold, type ChatShiftAnchor } from "./chatSpacerDrift";

interface MountedRowTops { rows: ChatShiftAnchor[]; heights: number[] }

function mountedRowElements(el: HTMLElement): HTMLElement[] {
  return Array.from(el.querySelectorAll<HTMLElement>("[data-chat-window-row]"));
}

function mountedRowTops(el: HTMLElement, elements: readonly HTMLElement[] = mountedRowElements(el), origin = el.getBoundingClientRect().top - el.scrollTop): MountedRowTops {
  const rows: ChatShiftAnchor[] = [];
  const heights: number[] = [];
  for (const row of elements) {
    const box = row.getBoundingClientRect();
    const body = row.querySelector<HTMLElement>("[data-message-id]");
    rows.push({ id: row.dataset.chatWindowRow!, top: box.top - origin, height: box.height,
      sourceKey: body?.dataset.sourceMessageId, sourceOrdinal: body?.dataset.sourceMessageOrdinal,
      contentTop: body ? body.getBoundingClientRect().top - origin : undefined,
      unsent: row.hasAttribute("data-chat-unsent") || undefined });
    heights.push(box.height);
  }
  return { rows, heights };
}

interface ChatWindowRow { msg: { id: string; sourceMessageId?: string; presentationKey?: string; inboundKind?: string }; item?: TimelineItem }

export function quietChatRowEstimate(row: ChatWindowRow, touch: boolean): number | undefined {
  const event = row.item?.kind === "tool" ? row.item.event : undefined;
  return row.msg.inboundKind === "tab" || row.msg.inboundKind === "report" || row.msg.inboundKind === "mesh" || event?.fileChangeSummary || event?.agents
    ? touch ? 44 : 32
    : undefined;
}

const MAX_MEASURED_HEIGHTS = 4096;

export function resolveInitialViewportHeight(el: HTMLElement | null): number {
  if (el && el.clientHeight > 0) return el.clientHeight;
  if (typeof window !== "undefined" && window.innerHeight > 0) return window.innerHeight;
  return 0;
}

function translateRows(rows: HTMLElement | null, translation: number): boolean {
  const transform = translation === 0 ? "" : `translateY(${translation}px)`;
  if (!rows || rows.style.transform === transform) return false;
  rows.style.transform = transform;
  return true;
}

interface MountedViewport extends ChatViewportGeometry {
  measured: MountedRowTops | null;
  nativeTop: number;
  naturalHeight: number;
  padding: number;
  layoutHeight: number;
  prefix: number;
  mode: "pinned" | "detached";
}

function placedRows(measured: MountedRowTops, delta: number): MountedRowTops {
  if (delta === 0) return measured;
  return { ...measured, rows: measured.rows.map(row => ({ ...row, top: row.top + delta,
    contentTop: row.contentTop == null ? undefined : row.contentTop + delta })) };
}

export function useMountedChatWindow({ rows, sourceRevision = rows, scrollRef, active, followTailRef, sessionKey, scrollMemoryKey = sessionKey, initialPosition, prependVersion, userScrollingRef, mountedRangeKeysRef }: {
  rows: readonly ChatWindowRow[];
  sourceRevision?: unknown;
  scrollRef: RefObject<HTMLDivElement | null>;
  active: boolean;
  followTailRef: MutableRefObject<boolean>;
  sessionKey: string;
  scrollMemoryKey?: string;
  initialPosition?: ChatScrollState | null;
  prependVersion?: unknown;
  userScrollingRef?: MutableRefObject<boolean>;
  mountedRangeKeysRef?: MutableRefObject<MountedEnrichRange | null>;
}) {
  const heights = useRef(new Map<string, number>());
  const cardKinds = useRef(new Map<string, boolean>());
  const journalTabId = useContext(ChatStateJournalScope);
  const persisted = initialPosition ?? getPersistedChatScrollState(scrollMemoryKey);
  const initial = initialChatScrollAnchor(persisted);
  const activeRef = useRef(false);
  const viewport = useRef({ top: initial.top, height: active ? resolveInitialViewportHeight(scrollRef.current) : 0 });
  const anchorRef = useRef<ChatContentAnchor | null>(initial.anchor);
  const keyRef = useRef(sessionKey);
  const transcriptRef = useRef<ChatTranscriptIndex | undefined>(undefined);
  const targetRef = useRef<string | null>(null);
  const startIntentRef = useRef<"none" | "once" | "seeking">("none");
  const [revision, setRevision] = useState(0);
  const driftRef = useRef(0);
  const translationRef = useRef(0);
  const unfoldedOlderPageRef = useRef(false);
  const pendingFoldRef = useRef<ChatPendingFold | null>(null);
  const foldBlockedUntilRestRef = useRef(false);
  const foldVerifyFrameRef = useRef<number | null>(null);
  const anchorFrameRef = useRef<MountedViewport | null>(null);
  const velocityRef = useRef<ChatScrollVelocityState | null>(null);
  const flushingRef = useRef(false);
  const topSpacerRef = useRef<HTMLDivElement>(null);
  const bottomSpacerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const extentGuardRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  // The cache stores content coordinates so native-only movement can reuse its rows.
  const layoutEpochRef = useRef(0);
  const measuredRowsRef = useRef<{
    stamp: ChatRowsLayoutStamp & { elements: readonly HTMLElement[] };
    measured: MountedRowTops;
  } | null>(null);
  const layoutChain = useRef(new MountedLayoutChain());
  const chainSource = useRef(sourceRevision);
  const settleFrame = useRef<number | null>(null);
  const settled = useRef(false);
  const scrollChain = useRef(false);
  const settleLayout = useRef<() => void>(() => {});
  const resetLayoutChain = useCallback(() => {
    layoutChain.current.reset();
    settled.current = false;
    scrollChain.current = false;
  }, []);
  if (chainSource.current !== sourceRevision) {
    resetLayoutChain();
    chainSource.current = sourceRevision;
  }
  const scheduleSettlement = useCallback(() => {
    if (!layoutChain.current.deferred || settled.current || settleFrame.current != null
      || scrollChain.current || userScrollingRef?.current || driftRef.current !== 0) return;
    settleFrame.current = window.requestAnimationFrame(() => {
      settleFrame.current = null;
      if (scrollChain.current || userScrollingRef?.current || driftRef.current !== 0) return;
      layoutChain.current.reset();
      settled.current = true;
      settleLayout.current();
    });
  }, [userScrollingRef]);
  const clearPendingFold = useCallback(() => {
    pendingFoldRef.current = null;
    if (foldVerifyFrameRef.current != null) window.cancelAnimationFrame(foldVerifyFrameRef.current);
    foldVerifyFrameRef.current = null;
  }, []);
  const verifyPendingFold = useCallback((el: HTMLElement, fromVerifyFrame = false): boolean => {
    const pending = pendingFoldRef.current;
    if (!pending) return false;
    const actualTop = el.scrollTop;
    const outcome = checkChatFoldProgress(pending, actualTop);
    if (outcome.kind === "accepted") {
      if (fromVerifyFrame || actualTop !== pending.writtenTop) clearPendingFold();
      return false;
    }
    if (outcome.kind === "retry") {
      const applied = writeChatScrollPosition(el, outcome.target, { before: actualTop, nativeBefore: outcome.target });
      pendingFoldRef.current = { beforeTop: actualTop, writtenTop: applied, foldDelta: applied - actualTop, reverted: pending.reverted + 1 };
      const before = anchorFrameRef.current;
      if (before) {
        const nextSnapshot = { ...before, scrollTop: applied, nativeTop: chatNativeScrollTop(el, applied) };
        anchorFrameRef.current = nextSnapshot;
        recordMountedScrollGeometry(el, nextSnapshot);
      }
      return true;
    }
    clearPendingFold();
    foldBlockedUntilRestRef.current = true;
    adjustChatScrollCorrection(el, outcome.driftDelta);
    const spacer = topSpacerRef.current;
    const base = live.current.range.top;
    const currentOffset = (Number.parseFloat(spacer?.style.height ?? "") || 0) + translationRef.current;
    const nextDrift = driftRef.current + outcome.driftDelta;
    const nextHeight = chatSpacerHeight(base, nextDrift);
    const nextTranslation = chatSpacerTranslation(base, nextDrift);
    const rowDelta = nextHeight + nextTranslation - currentOffset;
    if (spacer) spacer.style.height = `${nextHeight}px`;
    translateRows(rowsRef.current, nextTranslation);
    driftRef.current = nextDrift;
    translationRef.current = nextTranslation;
    unfoldedOlderPageRef.current = nextDrift < 0;
    const before = anchorFrameRef.current;
    if (before) {
      const placed = before.measured ? placedRows(before.measured, rowDelta) : null;
      const nextSnapshot = { ...before, measured: placed, scrollTop: actualTop, nativeTop: chatNativeScrollTop(el, actualTop) };
      anchorFrameRef.current = nextSnapshot;
      recordMountedScrollGeometry(el, nextSnapshot);
    }
    setUnfoldedChatOlderDrift(el, unfoldedOlderPageRef.current);
    return true;
  }, [clearPendingFold]);
  const scheduleFoldVerify = useCallback((el: HTMLElement) => {
    if (foldVerifyFrameRef.current != null) window.cancelAnimationFrame(foldVerifyFrameRef.current);
    foldVerifyFrameRef.current = window.requestAnimationFrame(() => {
      foldVerifyFrameRef.current = null;
      if (scrollRef.current !== el || !live.current.active) return;
      if (verifyPendingFold(el, true) && pendingFoldRef.current) scheduleFoldVerify(el);
    });
  }, [scrollRef, verifyPendingFold]);
  useLayoutEffect(() => () => {
    if (settleFrame.current != null) window.cancelAnimationFrame(settleFrame.current);
    settleFrame.current = null;
    clearPendingFold();
    foldBlockedUntilRestRef.current = false;
    resetLayoutChain();
  }, [sessionKey, active, clearPendingFold, resetLayoutChain]);
  if (keyRef.current !== sessionKey) {
    resetLayoutChain();
    keyRef.current = sessionKey;
    driftRef.current = 0;
    translationRef.current = 0;
    unfoldedOlderPageRef.current = false;
    pendingFoldRef.current = null;
    foldBlockedUntilRestRef.current = false;
    anchorFrameRef.current = null;
    measuredRowsRef.current = null;
    layoutEpochRef.current += 1;
    velocityRef.current = null;
    heights.current.clear();
    cardKinds.current.clear();
    transcriptRef.current = undefined;
    anchorRef.current = initial.anchor;
    viewport.current = { top: initial.top, height: active ? resolveInitialViewportHeight(scrollRef.current) : 0 };
    targetRef.current = null;
    startIntentRef.current = "none";
    followTailRef.current = initial.pinned;
  }
  if (active && !activeRef.current) {
    resetLayoutChain();
    driftRef.current = 0;
    translationRef.current = 0;
    unfoldedOlderPageRef.current = false;
    pendingFoldRef.current = null;
    foldBlockedUntilRestRef.current = false;
    anchorFrameRef.current = null;
    measuredRowsRef.current = null;
    layoutEpochRef.current += 1;
    velocityRef.current = null;
    heights.current.clear();
    cardKinds.current.clear();
    transcriptRef.current = undefined;
    anchorRef.current = initial.anchor;
    viewport.current = { top: initial.top, height: resolveInitialViewportHeight(scrollRef.current) };
    targetRef.current = null;
    startIntentRef.current = "none";
    followTailRef.current = initial.pinned;
  } else if (!active && activeRef.current) {
    resetLayoutChain();
    driftRef.current = 0;
    translationRef.current = 0;
    unfoldedOlderPageRef.current = false;
    pendingFoldRef.current = null;
    foldBlockedUntilRestRef.current = false;
    startIntentRef.current = "none";
  }
  activeRef.current = active;
  const transcript = useMemo(() => {
    const touch = typeof window !== "undefined" && ((scrollRef.current?.clientWidth || window.innerWidth) <= 480 || Boolean(window.matchMedia?.("(pointer: coarse)").matches));
    const next = indexChatTranscript(rows.map(row => ({ id: row.msg.id, sourceMessageId: row.msg.sourceMessageId, presentationKey: row.msg.presentationKey, aliases: row.item ? timelineItemAliases(row.item) : undefined, estimatedHeight: quietChatRowEstimate(row, touch) })), heights.current, transcriptRef.current);
    transcriptRef.current = next;
    if (heights.current.size > MAX_MEASURED_HEIGHTS) {
      for (const id of heights.current.keys()) {
        if (!next.byId.has(id)) {
          heights.current.delete(id);
          if (heights.current.size <= MAX_MEASURED_HEIGHTS) break;
        }
      }
    }
    if (cardKinds.current.size > MAX_MEASURED_HEIGHTS) {
      for (const id of cardKinds.current.keys()) {
        if (!next.byId.has(id)) cardKinds.current.delete(id);
        if (cardKinds.current.size <= MAX_MEASURED_HEIGHTS) break;
      }
    }
    return next;
  }, [rows, sessionKey]);
  const seekingStart = !followTailRef.current && startIntentRef.current !== "none";
  const anchorIndex = followTailRef.current || seekingStart || anchorRef.current == null ? -1 : indexedChatAnchor(transcript, anchorRef.current);
  const anchoredTop = seekingStart ? 0 : anchorIndex < 0 ? viewport.current.top : transcript.geometry.offset(anchorIndex) - anchorRef.current!.offset;
  const targetIndex = targetRef.current == null ? -1 : transcript.byId.get(targetRef.current) ?? -1;
  const proposedRange = mountedChatWindowFromGeometry({ geometry: transcript.geometry, scrollTop: anchoredTop, viewportHeight: viewport.current.height,
    active, pinned: followTailRef.current, velocity: seekingStart ? 0 : velocityRef.current?.velocity ?? 0,
    targetIndex: targetIndex >= 0 ? targetIndex
      : (viewport.current.height === 0 || !scrollRef.current || anchorFrameRef.current == null) && anchorIndex >= 0
        ? anchorIndex : undefined });
  const range = layoutChain.current.grow(proposedRange, transcript.geometry, scrollChain.current || userScrollingRef?.current);
  const writeMountedRangeKeys = useCallback((currentTranscript: ChatTranscriptIndex, currentRange: { start: number; end: number }) => {
    if (!mountedRangeKeysRef) return;
    const startMsg = currentTranscript.messages[currentRange.start];
    const endMsg = currentRange.end > currentRange.start ? currentTranscript.messages[currentRange.end - 1] : undefined;
    mountedRangeKeysRef.current = {
      key: sessionKey,
      startKey: startMsg ? (startMsg.sourceMessageId ?? startMsg.id) : null,
      endKey: endMsg ? (endMsg.sourceMessageId ?? endMsg.id) : null,
      atTail: currentRange.end >= currentTranscript.messages.length,
    };
  }, [mountedRangeKeysRef, sessionKey]);
  writeMountedRangeKeys(transcript, range);
  const live = useRef({ transcript, range, active, prependVersion });
  const continuedTopRef = useRef<string | undefined>(undefined);
  const pendingRangeRef = useRef(range);
  const measureRows = useCallback((el: HTMLElement, origin: number): MountedRowTops => {
    const container = rowsRef.current;
    if (!container) return mountedRowTops(el, mountedRowElements(el), origin);
    const cached = measuredRowsRef.current;
    const epoch = layoutEpochRef.current;
    const elements = cached?.stamp.epoch === epoch ? cached.stamp.elements : mountedRowElements(container);
    rememberChatCardKinds(elements, cardKinds.current);
    if (syncChatCardEdges(elements, live.current.transcript, cardKinds.current)) layoutEpochRef.current += 1;
    const box = container.getBoundingClientRect();
    const top = box.top - origin;
    const cachedTop = cached?.stamp.top;
    const stamp = { epoch: layoutEpochRef.current, elements, top: cachedTop != null && Math.abs(top - cachedTop) < 0.02 ? cachedTop : top, height: box.height };
    if (cached && sameChatRowsLayout(cached.stamp, stamp)) return cached.measured;
    const measured = mountedRowTops(el, elements, origin);
    measuredRowsRef.current = { stamp, measured };
    return measured;
  }, []);
  useLayoutEffect(() => {
    recordChatMountedState(journalTabId, range.start, range.end, transcript.messages.length, transcript.duplicateIdCount);
    const previous = live.current;
    if (!Object.is(previous.prependVersion, prependVersion)) {
      continuedTopRef.current = previous.transcript.messages[0]?.id;
      if (previous.transcript.messages.length > 0 && !followTailRef.current) unfoldedOlderPageRef.current = true;
    }
    if (previous.transcript !== transcript || previous.range.start !== range.start || previous.range.end !== range.end) {
      layoutEpochRef.current += 1;
    }
    live.current = { transcript, range, active, prependVersion };
    pendingRangeRef.current = range;
  });

  useLayoutEffect(() => {
    if (!DEV_BUILD || !active) return;
    return registerChatTraceProbe(sessionKey, () => {
      const frame = anchorFrameRef.current;
      const anchor = frame?.measured && chatShiftAnchorAt(frame.measured.rows, frame.measured.heights, frame.scrollTop);
      const row = anchor && Array.from(scrollRef.current?.querySelectorAll<HTMLElement>("[data-chat-window-row]") ?? [])
        .find(row => row.dataset.chatWindowRow === anchor.id);
      return [driftRef.current, chatSpacerTranslation(live.current.range.top, driftRef.current), live.current.range.start,
        live.current.range.end, row ? traceIdentity(anchor?.id) : 0, row?.getBoundingClientRect().top ?? 0];
    });
  }, [active, sessionKey, scrollRef]);

  const commitRevision = useCallback((sync: boolean) => {
    if (!layoutChain.current.publish()) {
      layoutChain.current.freeze(live.current.range);
      scheduleSettlement();
      recordChatStateWrite(journalTabId, ChatStateWriter.MountedLayoutStop, false);
      return;
    }
    recordChatStateWrite(journalTabId, ChatStateWriter.MountedRange, true, pendingRangeRef.current.start);
    if (!sync || flushingRef.current) {
      setRevision((previous) => previous + 1);
      return;
    }
    flushingRef.current = true;
    try {
      flushSync(() => setRevision((previous) => previous + 1));
    } finally {
      flushingRef.current = false;
    }
  }, [journalTabId, scheduleSettlement]);

  const reconcileLayout = useCallback((intent?: ChatViewportIntent, requireRows = false, nativeFrame = false): MountedViewport | null => {
    if (layoutChain.current.stopped) return anchorFrameRef.current;
    const el = scrollRef.current;
    const spacer = topSpacerRef.current;
    if (!el || !spacer || !live.current.active) return null;
    const clientHeight = el.clientHeight;
    if (clientHeight === 0) return null;
    const { range, transcript: current } = live.current;
    const base = range.top;
    const owned = userScrollingRef?.current ?? false;
    if (intent?.kind === "start") {
      startIntentRef.current = intent.seeking ? "seeking" : "none";
    } else if (intent != null || followTailRef.current || owned) {
      startIntentRef.current = "none";
    }
    const effectiveIntent: ChatViewportIntent | undefined = intent
      ?? (startIntentRef.current !== "none" ? { kind: "start", seeking: startIntentRef.current === "seeking" } : undefined);
    if (intent == null && startIntentRef.current === "once") startIntentRef.current = "none";
    if (effectiveIntent != null) clearPendingFold();
    else if (pendingFoldRef.current) verifyPendingFold(el);
    const preserve = effectiveIntent == null && (!followTailRef.current || owned);
    const before = anchorFrameRef.current;
    const scrollTop = el.scrollTop;
    const scrollHeight = el.scrollHeight;
    const nativeTop = preserve || effectiveIntent?.kind === "disclosure" ? chatScrollAnchorTop(el, scrollTop) : scrollTop;
    const nativeSample = chatNativeScrollTop(el, scrollTop);
    const topHeight = Number.parseFloat(spacer.style.height) || 0;
    const bottomSpacer = bottomSpacerRef.current;
    const bottomHeight = Number.parseFloat(bottomSpacer?.style.height ?? "") || 0;
    const currentOffset = topHeight + translationRef.current;
    const content = contentRef.current;
    const guard = extentGuardRef.current;
    const surface = el.getBoundingClientRect();
    const origin = surface.top - scrollTop;
    const measured = preserve || requireRows || (effectiveIntent != null && effectiveIntent.kind !== "tail") ? measureRows(el, origin) : null;
    const reused = nativeFrame && before && measured === before.measured
      && clientHeight === before.clientHeight && scrollHeight === before.scrollHeight ? before : null;
    const outerHeight = reused?.naturalHeight ?? content?.getBoundingClientRect().height ?? scrollHeight;
    const style = !reused && guard ? el.ownerDocument.defaultView?.getComputedStyle(el) : null;
    const padding = reused?.padding ?? (
      (Number.parseFloat(style?.paddingTop ?? "") || 0) + (Number.parseFloat(style?.paddingBottom ?? "") || 0)
    );
    const insideHeight = surface.height - (Number.parseFloat(style?.borderTopWidth ?? "") || 0)
      - (Number.parseFloat(style?.borderBottomWidth ?? "") || 0);
    const layoutHeight = reused?.layoutHeight ?? (Math.abs(insideHeight - clientHeight) <= 1 ? insideHeight : clientHeight);
    const prefix = reused?.prefix ?? (preserve || effectiveIntent?.kind === "reveal" || effectiveIntent?.kind === "restore" || effectiveIntent?.kind === "disclosure"
      ? spacer.getBoundingClientRect().top - origin : 0);

    let match: ReturnType<typeof matchChatShiftAnchor> = null;
    if (preserve && before?.measured && measured && before.measured !== measured) {
      const { rows, heights } = before.measured;
      const stableTop = Math.max(nativeTop, before.scrollTop);
      const visible = chatShiftAnchorsForViewport(rows, heights, stableTop, clientHeight);
      const continuedIndex = rows.findIndex(row => row.id === continuedTopRef.current);
      if (continuedIndex >= 0 && rows[continuedIndex].top + heights[continuedIndex] > nativeTop) {
        // A prepended command run grows toward older history.
        match = matchChatShiftAnchor(rows.slice(continuedIndex + 1), measured.rows, nativeTop);
      }
      match ??= matchChatShiftAnchor(visible, measured.rows, stableTop);
      if (nativeTop !== stableTop) {
        match ??= matchChatShiftAnchor(
          chatShiftAnchorsForViewport(rows, heights, nativeTop, clientHeight), measured.rows, nativeTop,
        );
      }
      if (!match) {
        const retained = rows.slice().sort((a, b) => Math.abs(a.top - nativeTop) - Math.abs(b.top - nativeTop));
        match = matchChatShiftAnchor(retained, measured.rows, stableTop);
      }
      if (!match && rows.length > 0 && measured.rows.length > 0) {
        const prior = chatStableShiftAnchorAt(rows, heights, before.scrollTop, before.clientHeight) ?? rows[0];
        const index = prior ? (current.byId.get(prior.id) ?? (prior.sourceKey ? current.bySource.get(prior.sourceKey) : undefined)) : undefined;
        if (prior && index != null) {
          const predictedTop = prefix + currentOffset - base + current.geometry.offset(index);
          match = { index: 0, shift: predictedTop - prior.top };
        }
      }
    }
    const hold = chatScrollGestureHold(el);
    const detachedOwned = owned && !followTailRef.current;
    const lowWaterFoldAt = detachedOwned && !hold.scrollbarDrag && !foldBlockedUntilRestRef.current
      ? clientHeight * (hold.touching ? 0.5 : 1.5)
      : undefined;
    const upward = before != null && (nativeSample < before.nativeTop || (nativeTop <= 0 && chatScrollDirection(el) === -1));
    const next = effectiveIntent?.kind === "disclosure"
      ? { drift: 0, scrollBy: 0 }
      : chatSpacerAfterLayout({
          base,
          drift: preserve ? driftRef.current : 0,
          shift: match?.shift ?? 0,
          absorb: preserve && (match != null || (measured != null && measured === before?.measured)),
          currentOffset,
          foldAt: preserve ? nativeTop : undefined,
          gestureOwned: owned,
          upward,
          lowWaterFoldAt,
          lowWaterForce: unfoldedOlderPageRef.current,
          holdScrollTop: detachedOwned && hold.scrollbarDrag,
        });
    const nextHeight = chatSpacerHeight(base, next.drift);
    const translation = chatSpacerTranslation(base, next.drift);
    const rowDelta = nextHeight + translation - currentOffset;
    const bottom = bottomSpacer ? range.bottom : bottomHeight;
    const contentHeight = outerHeight + nextHeight - topHeight + bottom - bottomHeight;
    const naturalMaximum = Math.max(0, contentHeight + padding - layoutHeight);
    let target = nativeTop + next.scrollBy;
    let mode = followTailRef.current ? "pinned" as const : "detached" as const;
    if (effectiveIntent?.kind === "start") { target = 0; mode = "detached"; }
    if (effectiveIntent?.kind === "tail") { target = naturalMaximum; mode = "pinned"; }
    if (effectiveIntent?.kind === "position") target = effectiveIntent.top;
    if (effectiveIntent?.kind === "disclosure") {
      target = effectiveIntent.scrollTopBefore + effectiveIntent.shift + rowDelta;
      if (effectiveIntent.intent === "expand" && mode === "pinned" && target < naturalMaximum - CHAT_TAIL_TOLERANCE_PX) {
        mode = "detached";
        followTailRef.current = false;
      }
    }
    if (effectiveIntent?.kind === "restore") {
      const bookmark = effectiveIntent.bookmark;
      const index = bookmark.mode === "detached" ? indexedChatAnchor(current, bookmark.anchor) : -1;
      const row = index < 0 ? undefined : measured?.rows.find(row => row.id === current.messages[index].id);
      const anchorTop = bookmark.mode === "detached" && row
        ? (row.contentTop ?? row.top) + rowDelta - bookmark.anchor.offset : null;
      const resolved = chatScrollRestoreTarget(bookmark, anchorTop, naturalMaximum);
      target = resolved.top;
      mode = resolved.mode;
    }
    if (effectiveIntent?.kind === "reveal") {
      mode = "detached";
      const box = effectiveIntent.element.getBoundingClientRect();
      const top = box.top - origin + rowDelta;
      if (effectiveIntent.alignment === "center") target = top - (layoutHeight - box.height) / 2;
      else if (effectiveIntent.alignment === "start") target = top;
      else {
        const bottom = top + box.height;
        const above = top < scrollTop;
        const below = bottom > scrollTop + layoutHeight;
        if (above && !below) target = box.height > layoutHeight ? bottom - layoutHeight : top;
        if (below && !above) target = box.height > layoutHeight ? top : bottom - layoutHeight;
      }
    }
    const hasScrollAdjustment = next.scrollBy !== 0 || nativeTop !== scrollTop;
    if (effectiveIntent) {
      target = Math.max(0, Math.min(naturalMaximum, target));
    } else if (target > naturalMaximum && (hasScrollAdjustment || target - naturalMaximum > 1)) {
      target = Math.max(0, Math.min(naturalMaximum, target));
    } else if (!hasScrollAdjustment) {
      target = scrollTop;
    }
    const height = `${nextHeight}px`;
    const tailHeight = `${bottom}px`;
    // Protect intermediate layouts while committing the new content extent.
    const guardHeight = `${Math.max(0, contentHeight)}px`;
    if (guard && guard.style.minHeight !== guardHeight) guard.style.minHeight = guardHeight;
    if (spacer.style.height !== height) spacer.style.height = height;
    if (bottomSpacer && bottomSpacer.style.height !== tailHeight) bottomSpacer.style.height = tailHeight;
    translateRows(rowsRef.current, translation);
    driftRef.current = next.drift;
    translationRef.current = translation;
    const layoutChanged = before != null && (before.naturalHeight !== contentHeight || before.clientHeight !== clientHeight || before.layoutHeight !== layoutHeight);
    const lift = chatScrollLift(el, nativeSample, before?.nativeTop ?? nativeSample, layoutChanged);
    const holdingTail = chatScrollLiftDecision(lift, nativeSample - (before?.nativeTop ?? nativeSample), owned && chatScrollDirection(el) === -1) === "hold";
    let appliedTop = el.scrollTop;
    if (mode === "pinned" && (effectiveIntent == null || effectiveIntent.kind === "tail" || effectiveIntent.kind === "restore")
      && (holdingTail || Math.abs(naturalMaximum - appliedTop) <= CHAT_TAIL_TOLERANCE_PX)) target = appliedTop;
    if (target !== scrollTop && (effectiveIntent != null || Math.abs(target - scrollTop) >= 0.01)) {
      const request = mode === "pinned" && (effectiveIntent?.kind === "tail" || effectiveIntent?.kind === "restore")
        ? Math.ceil(naturalMaximum) + 1 : undefined;
      appliedTop = writeChatScrollPosition(el, target, { before: owned ? appliedTop : scrollTop, nativeBefore: scrollTop, request });
      if (detachedOwned && effectiveIntent == null && next.scrollBy > 0 && appliedTop > scrollTop) {
        pendingFoldRef.current = { beforeTop: scrollTop, writtenTop: appliedTop, foldDelta: appliedTop - scrollTop, reverted: 0 };
        scheduleFoldVerify(el);
      }
    }
    if (layoutChanged || (mode === "pinned" && !holdingTail && (effectiveIntent?.kind === "tail" || effectiveIntent?.kind === "restore"))) {
      setChatScrollRest(el, chatNativeScrollTop(el, appliedTop));
    }

    if (DEV_BUILD && chatTraceActive(keyRef.current)) {
      chatTraceEdge(keyRef.current, "absorb", [match?.shift ?? 0, Number(preserve), driftRef.current]);
      if (appliedTop !== nativeTop) chatTraceEdge(keyRef.current, "fold", [appliedTop - nativeTop]);
    }
    const placed = measured ? placedRows(measured, rowDelta) : null;
    const cached = measuredRowsRef.current;
    if (placed && cached && cached.measured === measured) {
      measuredRowsRef.current = { stamp: { ...cached.stamp, top: cached.stamp.top + rowDelta }, measured: placed };
    }
    continuedTopRef.current = undefined;
    const snapshot = { measured: placed, scrollTop: appliedTop, nativeTop: nativeSample, naturalHeight: contentHeight,
      layoutHeight, padding, clientHeight,
      scrollHeight: nextHeight === topHeight && bottom === bottomHeight ? scrollHeight : el.scrollHeight, prefix, mode };
    anchorFrameRef.current = snapshot;
    recordMountedScrollGeometry(el, snapshot);
    if (!preserve || next.drift >= 0) unfoldedOlderPageRef.current = false;
    setUnfoldedChatOlderDrift(el, unfoldedOlderPageRef.current);
    return snapshot;
  }, [clearPendingFold, followTailRef, measureRows, scheduleFoldVerify, scrollRef, userScrollingRef, verifyPendingFold]);

  const updateMountedRange = useCallback((captured: MountedViewport, captureAnchor: boolean, flush = false) => {
    if (layoutChain.current.stopped) return;
    const current = live.current;
    const { clientHeight, scrollTop, measured, prefix } = captured;
    // A pinned tail with zero drift derives its mounted slice purely from geometry and clientHeight,
    // avoiding forced spacer/row layout reads on every streamed chunk or scroll-to-bottom write.
    if (captured.mode === "pinned" && !userScrollingRef?.current) {
      anchorRef.current = null;
      const height = clientHeight;
      const total = current.transcript.geometry.offset(current.transcript.geometry.count);
      const top = Math.max(0, total - height);
      viewport.current = { top, height };
      const targetIndex = targetRef.current == null ? undefined : current.transcript.byId.get(targetRef.current);
      const candidate = mountedChatWindowFromGeometry({
        geometry: current.transcript.geometry,
        scrollTop: top,
        viewportHeight: height,
        active: current.active,
        pinned: true,
        targetIndex,
        velocity: 0,
      });
      const next = layoutChain.current.grow(candidate, current.transcript.geometry, scrollChain.current || userScrollingRef?.current);
      if (!sameMountedChatWindow(pendingRangeRef.current, next)) {
        pendingRangeRef.current = next;
        writeMountedRangeKeys(current.transcript, next);
        const needsSync = flush && !mountedChatWindowCoversVisibleViewport(
          current.range,
          current.transcript.geometry,
          top,
          height,
        );
        commitRevision(needsSync);
      }
      return;
    }
    const seekingStart = startIntentRef.current === "seeking";
    const velocity = seekingStart ? 0 : velocityRef.current?.velocity ?? 0;
    const base = current.range.top;
    const origin = prefix + chatSpacerHeight(base, driftRef.current) - base;
    const top = chatLayoutViewportTop(scrollTop, origin, chatSpacerTranslation(base, driftRef.current));
    if (seekingStart) {
      anchorRef.current = null;
      viewport.current = { top: 0, height: clientHeight };
    } else {
      if (captureAnchor && measured) {
        const wrapper = chatStableShiftAnchorAt(measured.rows, measured.heights, scrollTop, clientHeight);
        const wrapperPos = wrapper ? measured.rows.indexOf(wrapper) : -1;
        const wrapperHeight = wrapperPos >= 0 ? measured.heights[wrapperPos] : 0;
        const visible = wrapper != null && wrapper.top < scrollTop + clientHeight && wrapper.top + wrapperHeight > scrollTop;
        const index = visible ? current.transcript.byId.get(wrapper.id) : undefined;
        const identity = index == null ? undefined : current.transcript.identities[index];
        anchorRef.current = identity && wrapper ? { ...identity, offset: wrapper.top - scrollTop } : null;
      }
      viewport.current = { top, height: clientHeight };
    }
    const anchorIndex = seekingStart || anchorRef.current == null ? -1 : indexedChatAnchor(current.transcript, anchorRef.current);
    const anchoredTop = seekingStart ? 0 : anchorIndex < 0 ? top : current.transcript.geometry.offset(anchorIndex) - anchorRef.current!.offset;
    const targetIndex = targetRef.current == null ? undefined : current.transcript.byId.get(targetRef.current);
    if (
      targetIndex === undefined
      && captured.mode === "detached"
      && mountedChatWindowCoversViewport(current.range, current.transcript.geometry, anchoredTop, clientHeight, velocity)
    ) {
      return;
    }
    const candidate = mountedChatWindowFromGeometry({ geometry: current.transcript.geometry, scrollTop: anchoredTop,
      viewportHeight: clientHeight, active: current.active, pinned: captured.mode === "pinned", targetIndex, velocity });
    const next = layoutChain.current.grow(candidate, current.transcript.geometry, scrollChain.current || userScrollingRef?.current);
    if (!sameMountedChatWindow(pendingRangeRef.current, next)) {
      pendingRangeRef.current = next;
      writeMountedRangeKeys(current.transcript, next);
      const needsSync = flush && !mountedChatWindowCoversVisibleViewport(
        current.range,
        current.transcript.geometry,
        anchoredTop,
        clientHeight,
      );
      commitRevision(needsSync);
    }
  }, [commitRevision, userScrollingRef, writeMountedRangeKeys]);

  const jumpToTop = useCallback((seeking = false) => {
    resetLayoutChain();
    clearPendingFold();
    const el = scrollRef.current;
    followTailRef.current = false;
    startIntentRef.current = seeking ? "seeking" : "once";
    anchorRef.current = null;
    targetRef.current = null;
    velocityRef.current = null;
    const height = el?.clientHeight || viewport.current.height;
    viewport.current = { top: 0, height };
    anchorFrameRef.current = null;
    const current = live.current;
    const next = mountedChatWindowFromGeometry({ geometry: current.transcript.geometry, scrollTop: 0,
      viewportHeight: height, active: current.active, pinned: false });
    if (!sameMountedChatWindow(pendingRangeRef.current, next)) {
      pendingRangeRef.current = next;
      writeMountedRangeKeys(current.transcript, next);
      recordChatStateWrite(journalTabId, ChatStateWriter.MountedRange, true, next.start);
      setRevision((previous) => previous + 1);
    }
  }, [clearPendingFold, followTailRef, journalTabId, resetLayoutChain, scrollRef, writeMountedRangeKeys]);

  const jumpToTail = useCallback(() => {
    resetLayoutChain();
    clearPendingFold();
    const el = scrollRef.current;
    followTailRef.current = true;
    startIntentRef.current = "none";
    anchorRef.current = null;
    targetRef.current = null;
    velocityRef.current = null;
    const height = el?.clientHeight || viewport.current.height;
    const current = live.current;
    const total = current.transcript.geometry.offset(current.transcript.geometry.count);
    viewport.current = { top: Math.max(0, total - height), height };
    anchorFrameRef.current = null;
    const next = mountedChatWindowFromGeometry({ geometry: current.transcript.geometry, scrollTop: viewport.current.top,
      viewportHeight: height, active: current.active, pinned: true });
    pendingRangeRef.current = next;
    writeMountedRangeKeys(current.transcript, next);
    recordChatStateWrite(journalTabId, ChatStateWriter.MountedRange, true, next.start);
    setRevision((previous) => previous + 1);
  }, [clearPendingFold, followTailRef, journalTabId, resetLayoutChain, scrollRef, writeMountedRangeKeys]);

  const prepareMessage = useCallback((id: string) => {
    resetLayoutChain();
    clearPendingFold();
    const { transcript: current, range: mounted } = live.current;
    const index = current.bySource.get(id) ?? current.byId.get(id) ?? -1;
    if (index < 0 || (index >= mounted.start && index < mounted.end)) return false;
    followTailRef.current = false;
    startIntentRef.current = "none";
    anchorFrameRef.current = null;
    targetRef.current = current.messages[index].id;
    writeMountedRangeKeys(current, { start: index, end: index + 1 });
    recordChatStateWrite(journalTabId, ChatStateWriter.MountedRange, true, index);
    setRevision((previous) => previous + 1);
    return true;
  }, [clearPendingFold, followTailRef, journalTabId, resetLayoutChain, writeMountedRangeKeys]);

  const applyHeightEntries = useCallback((measured: ReadonlyArray<readonly [string, number]>, notify = true) => {
    if (layoutChain.current.stopped) return;
    const el = scrollRef.current;
    // A hidden scroller reports zero for every row; a laid-out row of zero height is a real measurement.
    if (!el || el.clientHeight === 0 || measured.length === 0) return;
    const { transcript: current } = live.current;
    let changed = false;
    const deltas: number[] = [];
    for (const [id, height] of measured) {
      if (!layoutChain.current.acceptHeight(id, height, scrollChain.current || userScrollingRef?.current)) { scheduleSettlement(); continue; }
      // A mounted row outside the current transcript still records its height, so a retained stale height never
      // reads as an unreported resize and re-enters this repair.
      heights.current.set(id, height);
      const index = current.byId.get(id);
      if (index == null) continue;
      if (DEV_BUILD && chatTraceActive(keyRef.current) && deltas.length < 32) {
        const delta = height - (current.geometry.offset(index + 1) - current.geometry.offset(index));
        if (delta !== 0) deltas.push(traceIdentity(id), delta);
      }
      changed = current.geometry.update(index, height) || changed;
    }
    if (DEV_BUILD && chatTraceActive(keyRef.current)) chatTraceEdge(keyRef.current, "resize", [measured.length, ...deltas]);
    recordChatStateWrite(journalTabId, ChatStateWriter.MountedHeight, changed,
      changed ? current.geometry.offset(current.geometry.count) : undefined);
    if (notify && changed && !userScrollingRef?.current) commitRevision(false);
  }, [commitRevision, journalTabId, scheduleSettlement, scrollRef, userScrollingRef]);

  const applyHeights = useCallback((measured: ReadonlyArray<readonly [HTMLElement, number]>) => {
    const entries: Array<readonly [string, number]> = [];
    for (const [row, height] of measured) {
      const id = row.dataset.chatWindowRow;
      if (id != null) entries.push([id, height]);
    }
    applyHeightEntries(entries);
  }, [applyHeightEntries]);

  const syncMeasuredHeights = useCallback((measured: MountedRowTops | null, notify = true, forceIds?: ReadonlySet<string>) => {
    if (!measured) return;
    const entries: Array<readonly [string, number]> = [];
    for (let index = 0; index < measured.rows.length; index += 1) {
      const id = measured.rows[index].id;
      const height = measured.heights[index];
      const previous = heights.current.get(id);
      if (forceIds?.has(id) || previous == null || Math.abs(height - previous) > 0.01) {
        entries.push([id, height]);
      }
    }
    applyHeightEntries(entries, notify);
  }, [applyHeightEntries]);

  const readViewport = useCallback((captureAnchor = true, flush = false, intent?: ChatViewportIntent, nativeFrame = false) => {
    if (intent?.kind === "disclosure") layoutEpochRef.current += 1;
    const captured = reconcileLayout(intent, false, nativeFrame);
    if (captured) {
      if (intent?.kind === "disclosure") syncMeasuredHeights(captured.measured, true);
      updateMountedRange(captured, captureAnchor, flush || intent?.kind === "disclosure");
    }
    return captured;
  }, [reconcileLayout, syncMeasuredHeights, updateMountedRange]);

  settleLayout.current = () => {
    layoutEpochRef.current += 1;
    const placed = reconcileLayout(undefined, true);
    if (placed) {
      syncMeasuredHeights(placed.measured, true);
      updateMountedRange(placed, false);
    }
  };

  useLayoutEffect(() => {
    if (!active) {
      translateRows(rowsRef.current, 0);
      if (topSpacerRef.current && topSpacerRef.current.style.height !== "") topSpacerRef.current.style.height = "";
      if (bottomSpacerRef.current && bottomSpacerRef.current.style.height !== "") bottomSpacerRef.current.style.height = "";
      if (extentGuardRef.current && extentGuardRef.current.style.minHeight !== "") extentGuardRef.current.style.minHeight = "";
      anchorFrameRef.current = null;
      measuredRowsRef.current = null;
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    let frame: number | null = null;
    // Commit synchronously only when the current mounted slice does not cover the visible viewport (blank imminent).
    const onScroll = () => {
      if (isWritingChatScrollPosition(el)) return;
      if (pendingFoldRef.current && verifyPendingFold(el)) {
        if (pendingFoldRef.current) scheduleFoldVerify(el);
        if (frame == null) {
          frame = window.requestAnimationFrame(() => {
            frame = null;
            targetRef.current = null;
            readViewport(true, true, undefined, true);
          });
        }
        return;
      }
      targetRef.current = null;
      reconcilePendingChatDisclosure(el);
      const programmatic = isProgrammaticScrollWrite(el);
      if (programmatic) resolveChatScrollDirection(el, 0, false, true);
      if (!programmatic) {
        resetLayoutChain();
        scrollChain.current = true;
        if (el.scrollTop > 0 || userScrollingRef?.current) startIntentRef.current = "none";
        const nativeSample = chatNativeScrollTop(el);
        velocityRef.current = nextChatScrollVelocity(velocityRef.current, nativeSample, performance.now());
        const before = anchorFrameRef.current;
        const contentHeight = contentRef.current?.getBoundingClientRect().height;
        const heightChanged = before != null && (
          contentHeight != null
            ? Math.abs(contentHeight - before.naturalHeight) > 0.5
            : Math.abs(el.scrollHeight - before.scrollHeight) > 1
        );
        const layoutChanged = before != null && (el.clientHeight !== before.clientHeight || heightChanged);
        const nativeDelta = before == null ? 0 : nativeSample - before.nativeTop;
        const direction = resolveChatScrollDirection(el, nativeDelta, layoutChanged, false);
        const lift = chatScrollLift(el, nativeSample, before?.nativeTop ?? nativeSample, layoutChanged);
        if (followTailRef.current && before != null
          && chatScrollLiftDecision(lift, nativeDelta, !!userScrollingRef?.current && direction === -1) === "detach") {
          followTailRef.current = false;
        }
        if (!followTailRef.current || userScrollingRef?.current) {
          if (before && layoutChanged) {
            layoutEpochRef.current += 1;
            const placed = reconcileLayout(undefined, false, false);
            syncMeasuredHeights(placed?.measured ?? null, false);
          }
        }
      } else if (followTailRef.current && driftRef.current === 0) {
        return;
      }
      if (frame != null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        targetRef.current = null;
        readViewport(true, true, undefined, true);
      });
    };
    el.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      recordMountedScrollGeometry(el, null);
      el.removeEventListener("scroll", onScroll, true);
      if (frame != null) window.cancelAnimationFrame(frame);
    };
  }, [active, followTailRef, readViewport, reconcileLayout, resetLayoutChain, scheduleFoldVerify, scrollRef, sessionKey, syncMeasuredHeights, userScrollingRef, verifyPendingFold]);

  // Compensate media loads before BeginMainFrame/rAF so images above the anchor never flash uncompensated for a frame.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!active || !el) return;
    const ElementCtor = el.ownerDocument.defaultView?.HTMLElement ?? HTMLElement;
    const onMediaSettle = (event: Event) => {
      const target = event.target;
      if (!(target instanceof ElementCtor)) return;
      unlockPendingChatImage(target);
      if (!live.current.active || el.clientHeight === 0) return;
      const row = target.closest<HTMLElement>("[data-chat-window-row]");
      if (!row && !contentRef.current?.contains(target)) return;
      resetLayoutChain();
      if (followTailRef.current && !userScrollingRef?.current) {
        readViewport(false, false, { kind: "tail" });
        return;
      }
      layoutEpochRef.current += 1;
      const placed = reconcileLayout(undefined, false, false);
      if (placed) {
        syncMeasuredHeights(placed.measured, true);
        updateMountedRange(placed, userScrollingRef?.current ?? false, true);
      }
    };
    const mediaRoot = rowsRef.current ?? contentRef.current ?? el;
    const mediaObserver = typeof MutationObserver === "undefined" ? null : new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes" && record.target instanceof ElementCtor) {
          const attr = record.attributeName;
          if (attr && record.oldValue === record.target.getAttribute(attr)) continue;
          // Blink updates ImageLoader in a microtask, so img.complete can still reflect the previous image here.
          lockPendingChatImage(record.target, true);
          continue;
        }
        if (record.type === "childList") {
          for (const node of record.addedNodes) {
            if (!(node instanceof ElementCtor)) continue;
            if (node.tagName === "IMG") lockPendingChatImage(node);
            else if (node.querySelectorAll) {
              for (const img of node.querySelectorAll<HTMLElement>("img")) lockPendingChatImage(img);
            }
          }
        }
      }
    });
    mediaObserver?.observe(mediaRoot, {
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ["src", "srcset"],
      childList: true,
      subtree: true,
    });
    el.addEventListener("load", onMediaSettle, true);
    el.addEventListener("error", onMediaSettle, true);
    return () => {
      mediaObserver?.disconnect();
      el.removeEventListener("load", onMediaSettle, true);
      el.removeEventListener("error", onMediaSettle, true);
    };
  }, [active, followTailRef, readViewport, reconcileLayout, resetLayoutChain, scrollRef, sessionKey, syncMeasuredHeights, updateMountedRange, userScrollingRef]);

  // One observer per shown session reports the scroller, its content and the mounted rows; rows join as they mount.
  const observerRef = useRef<ResizeObserver | null>(null);
  const observedRows = useRef(new Set<HTMLElement>());
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!active || !el) return;
    const unregisterDisclosure = registerChatDisclosureHost(el, "window", (pending) => {
      const shift = chatDisclosureAnchorShift(pending, measureChatDisclosureAfter(el, pending));
      if (shift == null) return false;
      resetLayoutChain();
      return readViewport(true, true, {
        kind: "disclosure",
        intent: pending.intent,
        shift,
        scrollTopBefore: pending.scrollTop,
      }) != null;
    });
    if (typeof ResizeObserver === "undefined") return unregisterDisclosure;
    let observedBounds = el.getBoundingClientRect();
    const observer = new ResizeObserver((entries) => {
      const bounds = el.getBoundingClientRect();
      if (bounds.width !== observedBounds.width || bounds.height !== observedBounds.height) {
        observedBounds = bounds;
        resetLayoutChain();
      }
      if (reconcilePendingChatDisclosure(el)) return;
      const snapshot = anchorFrameRef.current;
      const pinnedIdle = followTailRef.current && !userScrollingRef?.current;
      const measuredRows: Array<readonly [HTMLElement, number]> = [];
      const changed = entries.filter(entry => {
        const boxHeight = entry.borderBoxSize?.[0]?.blockSize;
        if (entry.target === contentRef.current && snapshot) {
          const actual = pinnedIdle && boxHeight != null ? boxHeight : entry.target.getBoundingClientRect().height;
          return Math.abs(actual - snapshot.naturalHeight) > 0.5;
        }
        const id = (entry.target as HTMLElement).dataset.chatWindowRow;
        if (id == null) return true;
        const previous = heights.current.get(id);
        // Keep detached row heights in fractional getBoundingClientRect units to avoid integer borderBoxSize churn.
        const actual = pinnedIdle && boxHeight != null
          ? boxHeight
          : (entry.target as HTMLElement).getBoundingClientRect().height;
        if (previous == null || Math.abs(actual - previous) > 0.01) {
          measuredRows.push([entry.target as HTMLElement, actual]);
          return true;
        }
        return false;
      });
      if (entries.length > 0 && changed.length === 0) return;
      layoutEpochRef.current += 1;
      applyHeights(measuredRows);
      readViewport(userScrollingRef?.current ?? false, true);
    });
    observer.observe(el);
    if (contentRef.current) observer.observe(contentRef.current);
    observerRef.current = observer;
    const rows = observedRows.current;
    return () => {
      unregisterDisclosure();
      observer.disconnect();
      observerRef.current = null;
      rows.clear();
    };
  }, [active, applyHeights, readViewport, resetLayoutChain, sessionKey, scrollRef, userScrollingRef]);

  useLayoutEffect(() => {
    if (!active) {
      translateRows(rowsRef.current, 0);
      if (topSpacerRef.current && topSpacerRef.current.style.height !== "") topSpacerRef.current.style.height = "";
      if (bottomSpacerRef.current && bottomSpacerRef.current.style.height !== "") bottomSpacerRef.current.style.height = "";
      if (extentGuardRef.current && extentGuardRef.current.style.minHeight !== "") extentGuardRef.current.style.minHeight = "";
      anchorFrameRef.current = null;
      measuredRowsRef.current = null;
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    const observer = observerRef.current;
    const observed = observedRows.current;
    const mounted = Array.from(el.querySelectorAll<HTMLElement>("[data-chat-window-row]"));
    const current = new Set(mounted);
    for (const row of observed) if (!current.has(row)) { observer?.unobserve(row); observed.delete(row); }
    // The observer keeps observed rows current; a newly mounted row is measured now so its first paint is placed.
    const fresh = observer ? mounted.filter((row) => !observed.has(row)) : mounted;
    rememberChatCardKinds(fresh, cardKinds.current);
    const edgeChanged = syncChatCardEdges(mounted, live.current.transcript, cardKinds.current);
    if (edgeChanged) layoutEpochRef.current += 1;
    const placed = reconcileLayout(undefined, fresh.length > 0 || edgeChanged);
    if (placed?.measured) {
      const freshIds = !edgeChanged && fresh.length > 0 ? new Set(fresh.map((row) => row.dataset.chatWindowRow!)) : undefined;
      syncMeasuredHeights(placed.measured, true, freshIds);
    }
    if (placed) updateMountedRange(placed, userScrollingRef?.current ?? false);
    scheduleSettlement();
    for (const row of fresh) if (observer) { observer.observe(row); observed.add(row); }
  });

  const reconcileDetachedLayout = useCallback(() => {
    const placed = reconcileLayout(undefined, false, false);
    if (placed) {
      syncMeasuredHeights(placed.measured, true);
      updateMountedRange(placed, false, false);
    }
    return placed;
  }, [reconcileLayout, syncMeasuredHeights, updateMountedRange]);

  const finishLayoutGesture = useCallback(() => {
    startIntentRef.current = "none";
    velocityRef.current = null;
    scrollChain.current = false;
    clearPendingFold();
    foldBlockedUntilRestRef.current = false;
    const deferred = layoutChain.current.deferred && !userScrollingRef?.current;
    if (!userScrollingRef?.current) {
      if (settleFrame.current != null) window.cancelAnimationFrame(settleFrame.current);
      settleFrame.current = null;
      layoutChain.current.reset();
      settled.current = true;
    }
    const placed = readViewport();
    if (deferred) syncMeasuredHeights(placed?.measured ?? null, true);
    return placed;
  }, [clearPendingFold, readViewport, syncMeasuredHeights, userScrollingRef]);

  const applyViewportIntent = useCallback((intent: ChatViewportIntent) => readViewport(true, false, intent), [readViewport]);

  const readContentAnchor = useCallback((top?: number): ChatContentAnchor | null => {
    const snapshot = anchorFrameRef.current;
    const el = scrollRef.current;
    const liveMeasured = el && el.clientHeight > 0
      ? measureRows(el, el.getBoundingClientRect().top - el.scrollTop)
      : null;
    const usingLive = liveMeasured != null && liveMeasured.rows.length > 0;
    const measured = usingLive ? liveMeasured : snapshot?.measured ?? null;
    if (!measured || measured.rows.length === 0) return null;
    const scrollTop = usingLive ? (top ?? el!.scrollTop) : (snapshot?.scrollTop ?? top ?? 0);
    const clientHeight = usingLive ? el!.clientHeight : (snapshot?.clientHeight ?? 0);
    const { rows, heights } = measured;
    const { transcript: current } = live.current;
    const row = chatStableShiftAnchorAt(rows, heights, scrollTop, clientHeight);
    if (!row) return null;
    const index = current.byId.get(row.id);
    if (index == null) return null;
    return { ...current.identities[index], offset: (row.contentTop ?? row.top) - scrollTop };
  }, [measureRows, scrollRef]);

  return { range, topSpacerRef, bottomSpacerRef, contentRef, extentGuardRef, rowsRef,
    reconcileDetachedLayout, finishLayoutGesture, applyViewportIntent, readContentAnchor, prepareMessage,
    jumpToTop, jumpToTail, syncViewport: readViewport, revision, identities: transcript.identities };
}
