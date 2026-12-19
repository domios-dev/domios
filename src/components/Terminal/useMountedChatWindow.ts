import { flushSync } from "react-dom";
import { DEV_BUILD } from "../../lib/devBuild";
import { chatTraceActive, chatTraceEdge, registerChatTraceProbe, traceIdentity } from "./chatGestureTraceRuntime";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import type { ChatContentAnchor } from "./chatAnchorModel";
import { getPersistedChatScrollState, isProgrammaticScrollWrite } from "./chatViewport";
import { initialChatScrollAnchor } from "./chatScrollMemory";
import {
  mountedChatWindowCoversViewport,
  mountedChatWindowCoversVisibleViewport,
  mountedChatWindowFromGeometry,
  nextChatScrollVelocity,
  sameChatRowsLayout,
  sameMountedChatWindow,
  type ChatRowsLayoutStamp,
  type ChatScrollVelocityState,
} from "./chatMountedWindow";
import { indexChatTranscript, indexedChatAnchor, type ChatTranscriptIndex } from "./chatMountedTranscript";
import type { MountedEnrichRange } from "./chatViewportEnrichment";
import { chatRenderTopSpacer, chatShiftAnchorAt, chatShiftAnchorsForViewport, chatSpacerAfterLayout, chatSpacerDriftForViewport, chatSpacerFold, chatSpacerHeight, matchChatShiftAnchor,
  chatSpacerTranslation, chatLayoutViewportTop, shouldAbsorbChatShift, unrecordedRowsAbove, type ChatShiftAnchor } from "./chatSpacerDrift";

interface MountedRowTops { rows: ChatShiftAnchor[]; heights: number[]; elements: HTMLElement[] }

function mountedRowElements(el: HTMLElement): HTMLElement[] {
  return Array.from(el.querySelectorAll<HTMLElement>("[data-chat-window-row]"));
}

function mountedRowTops(el: HTMLElement, elements = mountedRowElements(el), origin = el.getBoundingClientRect().top - el.scrollTop): MountedRowTops {
  const rows: ChatShiftAnchor[] = [];
  const heights: number[] = [];
  for (const row of elements) {
    const box = row.getBoundingClientRect();
    const body = row.querySelector<HTMLElement>("[data-message-id]");
    rows.push({ id: row.dataset.chatWindowRow!, top: box.top - origin, contentTop: body ? body.getBoundingClientRect().top - origin : undefined });
    heights.push(box.height);
  }
  return { rows, heights, elements };
}

interface ChatWindowRow { msg: { id: string; sourceMessageId?: string } }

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

function spacerPrefix(el: HTMLElement, spacer: HTMLElement): number {
  return spacer.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
}

export function useMountedChatWindow({ rows, scrollRef, active, followTailRef, sessionKey, userScrollingRef, mountedRangeKeysRef }: {
  rows: readonly ChatWindowRow[];
  scrollRef: RefObject<HTMLDivElement | null>;
  active: boolean;
  followTailRef: MutableRefObject<boolean>;
  sessionKey: string;
  userScrollingRef?: MutableRefObject<boolean>;
  mountedRangeKeysRef?: MutableRefObject<MountedEnrichRange | null>;
}) {
  const heights = useRef(new Map<string, number>());
  const persisted = getPersistedChatScrollState(sessionKey);
  const initial = initialChatScrollAnchor(persisted);
  const activeRef = useRef(false);
  const viewport = useRef({ top: initial.top, height: active ? resolveInitialViewportHeight(scrollRef.current) : 0 });
  const anchorRef = useRef<ChatContentAnchor | null>(initial.anchor);
  const keyRef = useRef(sessionKey);
  const transcriptRef = useRef<ChatTranscriptIndex | undefined>(undefined);
  const targetRef = useRef<string | null>(null);
  const [revision, setRevision] = useState(0);
  const driftRef = useRef(0);
  const renderedSpacerRef = useRef(0);
  const renderedTranslationRef = useRef(0);
  const lastViewportScrollTopRef = useRef<number | null>(null);
  const measuredPrefixRef = useRef<number | null>(null);
  const shiftAnchorsRef = useRef<readonly ChatShiftAnchor[]>([]);
  const applyingHeightsRef = useRef(false);
  const velocityRef = useRef<ChatScrollVelocityState | null>(null);
  const flushingRef = useRef(false);
  if (keyRef.current !== sessionKey) {
    keyRef.current = sessionKey;
    driftRef.current = 0;
    renderedSpacerRef.current = 0;
    renderedTranslationRef.current = 0;
    lastViewportScrollTopRef.current = null;
    measuredPrefixRef.current = null;
    shiftAnchorsRef.current = [];
    velocityRef.current = null;
    heights.current.clear();
    transcriptRef.current = undefined;
    anchorRef.current = initial.anchor;
    viewport.current = { top: initial.top, height: active ? resolveInitialViewportHeight(scrollRef.current) : 0 };
    targetRef.current = null;
    followTailRef.current = initial.pinned;
  }
  if (active && !activeRef.current) {
    anchorRef.current = initial.anchor;
    viewport.current = { top: initial.top, height: resolveInitialViewportHeight(scrollRef.current) };
    velocityRef.current = null;
    followTailRef.current = initial.pinned;
  }
  activeRef.current = active;
  const transcript = useMemo(() => {
    const next = indexChatTranscript(rows.map(({ msg }) => msg), heights.current, transcriptRef.current);
    transcriptRef.current = next;
    if (heights.current.size > MAX_MEASURED_HEIGHTS) {
      for (const id of heights.current.keys()) {
        if (!next.byId.has(id)) {
          heights.current.delete(id);
          if (heights.current.size <= MAX_MEASURED_HEIGHTS) break;
        }
      }
    }
    return next;
  }, [rows, sessionKey]);
  const topSpacerRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const anchorIndex = followTailRef.current || anchorRef.current == null ? -1 : indexedChatAnchor(transcript, anchorRef.current);
  const anchoredTop = anchorIndex < 0 ? viewport.current.top : transcript.geometry.offset(anchorIndex) - anchorRef.current!.offset;
  const targetIndex = targetRef.current == null ? -1 : transcript.byId.get(targetRef.current) ?? -1;
  const range = mountedChatWindowFromGeometry({ geometry: transcript.geometry, scrollTop: anchoredTop, viewportHeight: viewport.current.height,
    active, pinned: followTailRef.current, velocity: velocityRef.current?.velocity ?? 0,
    targetIndex: targetIndex >= 0 ? targetIndex : (viewport.current.height === 0 || !scrollRef.current) && anchorIndex >= 0 ? anchorIndex : undefined });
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
  const live = useRef({ transcript, range, active });
  const pendingRangeRef = useRef(range);
  // Row measurements are reused until the layout can have moved: a commit, an observed resize or a spacer write.
  const layoutEpochRef = useRef(0);
  const measuredRowsRef = useRef<{ stamp: ChatRowsLayoutStamp; measured: MountedRowTops } | null>(null);
  useLayoutEffect(() => {
    layoutEpochRef.current += 1;
  });
  const measureRows = useCallback((el: HTMLElement): MountedRowTops => {
    const elements = mountedRowElements(el);
    const container = rowsRef.current;
    const origin = el.getBoundingClientRect().top - el.scrollTop;
    if (!container) return mountedRowTops(el, elements, origin);
    const box = container.getBoundingClientRect();
    const stamp = { epoch: layoutEpochRef.current, elements, top: box.top - origin, height: box.height };
    const cached = measuredRowsRef.current;
    if (cached && sameChatRowsLayout(cached.stamp, stamp)) return cached.measured;
    const measured = mountedRowTops(el, elements, origin);
    measuredRowsRef.current = { stamp, measured };
    return measured;
  }, []);
  useLayoutEffect(() => {
    live.current = { transcript, range, active };
    pendingRangeRef.current = range;
  });

  useLayoutEffect(() => {
    if (!DEV_BUILD || !active) return;
    return registerChatTraceProbe(sessionKey, () => {
      const anchor = shiftAnchorsRef.current[0];
      const row = anchor && Array.from(scrollRef.current?.querySelectorAll<HTMLElement>("[data-chat-window-row]") ?? [])
        .find(row => row.dataset.chatWindowRow === anchor.id);
      return [driftRef.current, chatSpacerTranslation(live.current.range.top, driftRef.current), live.current.range.start,
        live.current.range.end, row ? traceIdentity(anchor?.id) : 0, row?.getBoundingClientRect().top ?? 0];
    });
  }, [active, sessionKey, scrollRef]);

  const commitRevision = useCallback((sync: boolean) => {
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
  }, []);

  const captureShiftAnchor = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return null;
    const measuredRows = measureRows(el);
    const { rows: tops, heights: measured, elements } = measuredRows;
    const next = chatShiftAnchorsForViewport(tops, measured, el.scrollTop, el.clientHeight);
    const nextIndex = next.length ? tops.indexOf(next[0]) : -1;
    const previous = matchChatShiftAnchor(shiftAnchorsRef.current, tops);
    const pending = unrecordedRowsAbove(tops, measured, Math.max(previous?.index ?? -1, nextIndex), heights.current);
    if (pending.length > 0 && !applyingHeightsRef.current) {
      applyingHeightsRef.current = true;
      try {
        applyHeightsRef.current(pending.map((index) => [elements[index], measured[index]] as const), false);
      } finally {
        applyingHeightsRef.current = false;
      }
      return null;
    }
    shiftAnchorsRef.current = next;
    return measuredRows;
  }, [measureRows, scrollRef]);

  const writeSpacerLayout = useCallback((spacer: HTMLElement | null, base: number, drift: number) => {
    const heightPx = chatSpacerHeight(base, drift);
    const translationPx = chatSpacerTranslation(base, drift);
    const height = `${heightPx}px`;
    const resized = spacer != null && spacer.style.height !== height;
    if (resized) spacer.style.height = height;
    if (translateRows(rowsRef.current, translationPx) || resized) layoutEpochRef.current += 1;
    renderedSpacerRef.current = heightPx;
    renderedTranslationRef.current = translationPx;
  }, []);

  // Runs after every layout change of the mounted rows, before paint, so a shift above the view never reaches the screen.
  const absorbShift = useCallback((capture = true) => {
    const el = scrollRef.current;
    const spacer = topSpacerRef.current;
    if (!el || !spacer || el.clientHeight === 0) return;
    const anchors = shiftAnchorsRef.current;
    const base = live.current.range.top;
    if (followTailRef.current) {
      if (driftRef.current !== 0 || renderedSpacerRef.current !== base || renderedTranslationRef.current !== 0) {
        writeSpacerLayout(spacer, base, 0);
      }
      if (DEV_BUILD && chatTraceActive(keyRef.current)) chatTraceEdge(keyRef.current, "absorb",
        [anchors.length ? matchChatShiftAnchor(anchors, measureRows(el).rows)?.shift ?? 0 : 0, 0, driftRef.current]);
      driftRef.current = 0;
      shiftAnchorsRef.current = [];
      measuredPrefixRef.current = null;
      anchorRef.current = null;
      return;
    }
    else {
      const prefix = spacerPrefix(el, spacer);
      measuredPrefixRef.current = prefix;
      const absorb = anchors.length > 0
        && shouldAbsorbChatShift({ pinned: false, userScrolling: userScrollingRef?.current ?? false });
      if (!absorb) {
        writeSpacerLayout(spacer, base, driftRef.current);
      }
      const currentSpacerHeight = Number.parseFloat(spacer.style.height) || 0;
      const currentOffset = currentSpacerHeight + renderedTranslationRef.current;
      const match = absorb ? matchChatShiftAnchor(anchors, measureRows(el).rows) : null;
      if (DEV_BUILD && chatTraceActive(keyRef.current)) {
        const traced = !absorb && anchors.length ? matchChatShiftAnchor(anchors, measureRows(el).rows) : match;
        chatTraceEdge(keyRef.current, "absorb", [traced?.shift ?? 0, Number(absorb), driftRef.current]);
      }
      const next = chatSpacerAfterLayout({
        base,
        drift: driftRef.current,
        shift: match?.shift ?? 0,
        absorb: match != null,
        currentOffset: match != null ? currentOffset : undefined,
      });
      driftRef.current = next.drift;
    }
    writeSpacerLayout(spacer, base, driftRef.current);
    if (capture) captureShiftAnchor();
  }, [captureShiftAnchor, followTailRef, measureRows, scrollRef, userScrollingRef, writeSpacerLayout]);

  const foldDrift = useCallback(() => {
    const spacer = topSpacerRef.current;
    const fold = chatSpacerFold(live.current.range.top, driftRef.current, scrollRef.current?.scrollTop);
    if (DEV_BUILD && fold.scrollBy !== 0) chatTraceEdge(keyRef.current, "fold", [fold.scrollBy]);
    driftRef.current = fold.drift;
    shiftAnchorsRef.current = [];
    measuredPrefixRef.current = null;
    lastViewportScrollTopRef.current = null;
    velocityRef.current = null;
    writeSpacerLayout(spacer, live.current.range.top, fold.drift);
    return fold.scrollBy;
  }, [scrollRef, writeSpacerLayout]);

  const clampTopSpacerDrift = useCallback((el: HTMLElement, spacer: HTMLElement, base: number, prefix: number, upwardTravel: number) => {
    const clampedDrift = chatSpacerDriftForViewport({
      base,
      drift: driftRef.current,
      scrollTop: el.scrollTop,
      prefix,
      upwardTravel,
    });
    const driftClamped = clampedDrift !== driftRef.current;
    if (driftClamped) {
      driftRef.current = clampedDrift;
      writeSpacerLayout(spacer, base, clampedDrift);
    }
    return driftClamped;
  }, [writeSpacerLayout]);

  const readViewport = useCallback((captureAnchor = true, skipShiftAnchor = false, flush = false, nativeScroll = false) => {
    const el = scrollRef.current;
    const spacer = topSpacerRef.current;
    if (!el || !spacer || el.clientHeight === 0) return;
    const current = live.current;
    const scrollTop = Math.max(0, el.scrollTop);
    const owned = userScrollingRef?.current ?? false;
    const previousTop = lastViewportScrollTopRef.current ?? scrollTop;
    const upwardTravel = nativeScroll && owned ? Math.max(0, previousTop - scrollTop) : 0;
    if (nativeScroll || !owned) lastViewportScrollTopRef.current = scrollTop;
    // A pinned tail with zero drift derives its mounted slice purely from geometry and clientHeight,
    // avoiding forced spacer/row layout reads on every streamed chunk or scroll-to-bottom write.
    if (followTailRef.current && driftRef.current === 0) {
      anchorRef.current = null;
      if (!current.active) return;
      const height = el.clientHeight;
      const total = current.transcript.geometry.offset(current.transcript.geometry.count);
      const top = Math.max(0, total - height);
      viewport.current = { top, height };
      const targetIndex = targetRef.current == null ? undefined : current.transcript.byId.get(targetRef.current);
      const next = mountedChatWindowFromGeometry({
        geometry: current.transcript.geometry,
        scrollTop: top,
        viewportHeight: height,
        active: current.active,
        pinned: true,
        targetIndex,
        velocity: 0,
      });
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
    const velocity = velocityRef.current?.velocity ?? 0;
    const prefix = spacerPrefix(el, spacer);
    const previousPrefix = measuredPrefixRef.current;
    // A rail can resize before ResizeObserver delivers it, without changing any mounted row height.
    if (!skipShiftAnchor && previousPrefix != null && Math.abs(prefix - previousPrefix) > 1
      && !followTailRef.current && userScrollingRef?.current) {
      absorbShift(false);
    }
    measuredPrefixRef.current = prefix;
    const driftClamped = clampTopSpacerDrift(el, spacer, current.range.top, prefix, upwardTravel);
    const captured = !skipShiftAnchor || driftClamped ? captureShiftAnchor() : null;
    const base = current.range.top;
    const origin = prefix + chatSpacerHeight(base, driftRef.current) - base;
    const top = chatLayoutViewportTop(el.scrollTop, origin, chatSpacerTranslation(base, driftRef.current));
    if (!current.active) return;
    if (captureAnchor) {
      const measured = captured ?? measureRows(el);
      const wrapper = chatShiftAnchorAt(measured.rows, measured.heights, el.scrollTop);
      const wrapperPos = wrapper ? measured.rows.indexOf(wrapper) : -1;
      const wrapperHeight = wrapperPos >= 0 ? measured.heights[wrapperPos] : 0;
      const visible = wrapper != null && wrapper.top < el.scrollTop + el.clientHeight && wrapper.top + wrapperHeight > el.scrollTop;
      const index = visible ? current.transcript.byId.get(wrapper.id) : undefined;
      const identity = index == null ? undefined : current.transcript.identities[index];
      anchorRef.current = identity && wrapper ? { ...identity, offset: wrapper.top - el.scrollTop } : null;
    }
    viewport.current = { top, height: el.clientHeight };
    const anchorIndex = anchorRef.current == null ? -1 : indexedChatAnchor(current.transcript, anchorRef.current);
    const anchoredTop = anchorIndex < 0 ? top : current.transcript.geometry.offset(anchorIndex) - anchorRef.current!.offset;
    const targetIndex = targetRef.current == null ? undefined : current.transcript.byId.get(targetRef.current);
    if (
      targetIndex === undefined
      && !followTailRef.current
      && mountedChatWindowCoversViewport(current.range, current.transcript.geometry, anchoredTop, el.clientHeight, velocity)
    ) {
      return;
    }
    const next = mountedChatWindowFromGeometry({ geometry: current.transcript.geometry, scrollTop: anchoredTop,
      viewportHeight: el.clientHeight, active: current.active, pinned: followTailRef.current, targetIndex, velocity });
    if (!sameMountedChatWindow(pendingRangeRef.current, next)) {
      pendingRangeRef.current = next;
      writeMountedRangeKeys(current.transcript, next);
      const needsSync = flush && !mountedChatWindowCoversVisibleViewport(
        current.range,
        current.transcript.geometry,
        anchoredTop,
        el.clientHeight,
      );
      commitRevision(needsSync);
    }
  }, [absorbShift, scrollRef, followTailRef, userScrollingRef, clampTopSpacerDrift, captureShiftAnchor, commitRevision, writeMountedRangeKeys]);

  const jumpToTop = useCallback(() => {
    const el = scrollRef.current;
    const spacer = topSpacerRef.current;
    followTailRef.current = false;
    anchorRef.current = null;
    targetRef.current = null;
    driftRef.current = 0;
    velocityRef.current = null;
    shiftAnchorsRef.current = [];
    measuredPrefixRef.current = null;
    lastViewportScrollTopRef.current = null;
    const height = el?.clientHeight || viewport.current.height;
    viewport.current = { top: 0, height };
    writeSpacerLayout(spacer, 0, 0);
    const current = live.current;
    const next = mountedChatWindowFromGeometry({ geometry: current.transcript.geometry, scrollTop: 0,
      viewportHeight: height, active: current.active, pinned: false });
    if (!sameMountedChatWindow(pendingRangeRef.current, next)) {
      pendingRangeRef.current = next;
      writeMountedRangeKeys(current.transcript, next);
      setRevision((previous) => previous + 1);
    }
  }, [followTailRef, scrollRef, writeMountedRangeKeys, writeSpacerLayout]);

  const jumpToTail = useCallback(() => {
    const el = scrollRef.current;
    followTailRef.current = true;
    anchorRef.current = null;
    targetRef.current = null;
    driftRef.current = 0;
    renderedTranslationRef.current = 0;
    velocityRef.current = null;
    shiftAnchorsRef.current = [];
    measuredPrefixRef.current = null;
    lastViewportScrollTopRef.current = null;
    const height = el?.clientHeight || viewport.current.height;
    const current = live.current;
    const total = current.transcript.geometry.offset(current.transcript.geometry.count);
    viewport.current = { top: Math.max(0, total - height), height };
    if (translateRows(rowsRef.current, 0)) layoutEpochRef.current += 1;
    const next = mountedChatWindowFromGeometry({ geometry: current.transcript.geometry, scrollTop: viewport.current.top,
      viewportHeight: height, active: current.active, pinned: true });
    pendingRangeRef.current = next;
    writeMountedRangeKeys(current.transcript, next);
    setRevision((previous) => previous + 1);
  }, [followTailRef, scrollRef, writeMountedRangeKeys]);

  const prepareMessage = useCallback((id: string) => {
    const { transcript: current, range: mounted } = live.current;
    const index = current.bySource.get(id) ?? current.byId.get(id) ?? -1;
    if (index < 0 || (index >= mounted.start && index < mounted.end)) return false;
    followTailRef.current = false;
    targetRef.current = current.messages[index].id;
    writeMountedRangeKeys(current, { start: index, end: index + 1 });
    setRevision((previous) => previous + 1);
    return true;
  }, [followTailRef, writeMountedRangeKeys]);

  useLayoutEffect(() => {
    if (!active) return;
    const el = scrollRef.current;
    if (!el) return;
    let frame: number | null = null;
    // Commit synchronously only when the current mounted slice does not cover the visible viewport (blank imminent).
    const onScroll = () => {
      targetRef.current = null;
      const programmatic = isProgrammaticScrollWrite(el);
      if (!programmatic) {
        velocityRef.current = nextChatScrollVelocity(velocityRef.current, el.scrollTop, performance.now());
      } else if (followTailRef.current && driftRef.current === 0) {
        return;
      }
      if (frame != null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        targetRef.current = null;
        readViewport(true, false, false, !programmatic);
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    readViewport(false);
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (frame != null) window.cancelAnimationFrame(frame);
    };
  }, [active, sessionKey, clampTopSpacerDrift, readViewport, scrollRef]);

  // Records row heights, then repairs the layout once: every read happens before the spacer and transform writes.
  const applyHeights = useCallback((measured: ReadonlyArray<readonly [HTMLElement, number]>, syncViewport = true) => {
    const el = scrollRef.current;
    // A hidden scroller reports zero for every row; a laid-out row of zero height is a real measurement.
    if (!el || el.clientHeight === 0) return;
    const { transcript: current } = live.current;
    let changed = false;
    const deltas: number[] = [];
    for (const [row, height] of measured) {
      const id = row.dataset.chatWindowRow;
      if (id == null) continue;
      // A mounted row outside the current transcript still records its height, so a retained stale height never
      // reads as an unreported resize and re-enters this repair.
      heights.current.set(id, height);
      const index = current.byId.get(id);
      if (index == null) continue;
      if (DEV_BUILD && chatTraceActive(keyRef.current) && deltas.length < 32) {
        const delta = height - (current.geometry.offset(index + 1) - current.geometry.offset(index));
        if (delta !== 0) deltas.push(traceIdentity(id), delta);
      }
      heights.current.set(id, height);
      changed = current.geometry.update(index, height) || changed;
    }
    if (DEV_BUILD && chatTraceActive(keyRef.current)) chatTraceEdge(keyRef.current, "resize", [measured.length, ...deltas]);
    absorbShift();
    if (changed && !userScrollingRef?.current) setRevision((previous) => previous + 1);
    if (syncViewport) readViewport(false, true);
  }, [absorbShift, readViewport, scrollRef, userScrollingRef]);
  const applyHeightsRef = useRef(applyHeights);
  applyHeightsRef.current = applyHeights;

  // One observer per shown session reports the scroller, its content and the mounted rows; rows join as they mount.
  const observerRef = useRef<ResizeObserver | null>(null);
  const observedRows = useRef(new Set<HTMLElement>());
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!active || !el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      layoutEpochRef.current += 1;
      applyHeightsRef.current(entries.filter((entry) => entry.target instanceof HTMLElement && entry.target.dataset.chatWindowRow != null)
        .map((entry) => [entry.target as HTMLElement, entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height] as const));
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    observerRef.current = observer;
    const rows = observedRows.current;
    return () => {
      observer.disconnect();
      observerRef.current = null;
      rows.clear();
    };
  }, [active, sessionKey, scrollRef]);

  useLayoutEffect(() => {
    if (!active) return;
    const el = scrollRef.current;
    if (!el) return;
    const observer = observerRef.current;
    const observed = observedRows.current;
    const mounted = Array.from(el.querySelectorAll<HTMLElement>("[data-chat-window-row]"));
    const current = new Set(mounted);
    for (const row of observed) if (!current.has(row)) { observer?.unobserve(row); observed.delete(row); }
    // The observer keeps observed rows current; a newly mounted row is measured now so its first paint is placed.
    const fresh = observer ? mounted.filter((row) => !observed.has(row)) : mounted;
    applyHeights(fresh.map((row) => [row, row.getBoundingClientRect().height] as const));
    for (const row of fresh) if (observer) { observer.observe(row); observed.add(row); }
  }, [active, transcript, range.start, range.end, applyHeights, scrollRef]);

  useLayoutEffect(absorbShift, [absorbShift, range.top]);

  const topSpacer = chatRenderTopSpacer({
    base: range.top,
    drift: driftRef.current,
    previousSpacer: renderedSpacerRef.current,
    userScrolling: userScrollingRef?.current ?? false,
    pinned: followTailRef.current,
  });

  return { range, topSpacer, topSpacerRef, rowsRef, foldDrift, prepareMessage,
    jumpToTop, jumpToTail, syncViewport: readViewport, revision, identities: transcript.identities };
}
