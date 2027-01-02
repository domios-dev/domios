import { DEV_BUILD } from "../../lib/devBuild";
import { chatTraceEdge, startChatGestureTrace } from "./chatGestureTraceRuntime";
import { packGesture } from "./chatGestureTrace";
import { useCallback, useLayoutEffect, useRef, type MutableRefObject, type RefObject } from "react";
import { useHeldState } from "../../hooks/useHeldState";
import { chatInnerScrollConsumesWheel, chatUserScrollChanged } from "./chatScrollDecisions";
import { chatNativeScrollTop, isChatViewportAtBottom, setChatScrollGestureHold, type ChatViewportGeometry } from "./chatViewport";
import {
  chatInstantScrollKey,
  chatScrollGestureAfterEvent,
  chatScrollKeyDirection,
  idleChatScrollGesture,
  isChatUserScrolling,
  isPointerOnChatScrollbar,
  shouldObserveChatScrollMotion,
  type ChatScrollGestureEvent,
} from "./chatScrollGesture";
import { chatScrollDiagnostic } from "./chatScrollDiagnostic";
import { chatScrollDirection, setChatScrollDirection, setChatScrollRest } from "./chatScrollDirection";

/** A touch shorter than this is a tap; a longer one holds the view. */
export const CHAT_TAP_MS = 300;

const TRACE_EVENT_ORDER: readonly ChatScrollGestureEvent[] = [
  "touchstart",
  "touchend",
  "scroll",
  "wheel",
  "scrollend",
  "frame",
  "reset",
  "pointerdown",
  "pointerup",
  "pointercancel",
  "keydown",
];

const EDITABLE_SELECTOR = "input, textarea, select, [contenteditable='true'], [contenteditable='']";
const SPACE_INTERACTIVE_SELECTOR = "button, a, summary, [role='button'], [role='checkbox']";
const INSTANT_SCROLL_WIDGET_SELECTOR = "[role='menu'], [role='listbox'], [role='tablist'], [role='slider'], [role='tree']";

function innerScrollConsumesDirection(el: HTMLDivElement, path: EventTarget[], direction: number): boolean {
  const view = el.ownerDocument.defaultView;
  if (!view) return false;
  for (const target of path) {
    if (target === el) break;
    if (!(target instanceof view.HTMLElement)) continue;
    const overflow = view.getComputedStyle(target).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && chatInnerScrollConsumesWheel(target, direction)) return true;
  }
  return false;
}

export interface ChatScrollGestureStart {
  awayFromBottom?: boolean;
  detachOnly?: boolean;
}

export function useChatScrollGesture(scrollRef: RefObject<HTMLDivElement | null>, active: boolean, sessionKey: string,
  onEnd: MutableRefObject<() => void>, onStart: MutableRefObject<(detail?: ChatScrollGestureStart) => void>, sharedUserScrolling?: MutableRefObject<boolean>,
  onInstantKey?: MutableRefObject<(target: "top" | "bottom") => boolean>) {
  const gesture = useRef(idleChatScrollGesture());
  // Every scroll event re-sets this; a no-op useState dispatch can still render once on a stale fiber lane.
  const [owned, setOwned] = useHeldState(false);
  const ownUserScrolling = useRef(false);
  const userScrolling = sharedUserScrolling ?? ownUserScrolling;
  const supportsScrollEnd = useRef(true);
  // When the current touch began, and how long the last one lasted: a hold, unlike a tap, keeps the view where it is.
  const touchStartedAt = useRef<number | null>(null);
  const lastTouchMs = useRef(0);
  const holding = useCallback(() => touchStartedAt.current != null && performance.now() - touchStartedAt.current > CHAT_TAP_MS, []);
  const held = useCallback(() => lastTouchMs.current > CHAT_TAP_MS, []);
  const reset = useCallback(() => {
    gesture.current = idleChatScrollGesture();
    if (scrollRef.current) {
      setChatScrollDirection(scrollRef.current, 0);
      setChatScrollGestureHold(scrollRef.current, { touching: false, scrollbarDrag: false });
    }
    userScrolling.current = false;
    setOwned(false);
    if (DEV_BUILD) chatTraceEdge(sessionKey, "gesture", [6, packGesture(gesture.current), 0]);
  }, [scrollRef, userScrolling, sessionKey]);

  const recordScroll = useCallback((before: ChatViewportGeometry, viewport: ChatViewportGeometry, nativeDelta: number) => {
    const direction = scrollRef.current ? chatScrollDirection(scrollRef.current) : 0;
    const startsMoving = !userScrolling.current && direction * nativeDelta > 0;
    if (startsMoving) gesture.current = chatScrollGestureAfterEvent(gesture.current, "wheel", {
      supportsScrollEnd: supportsScrollEnd.current, atBottom: isChatViewportAtBottom(viewport),
      positionChanged: true, towardBottom: direction > 0, canMove: true,
    });
    gesture.current = chatScrollGestureAfterEvent(gesture.current, "scroll", {
      supportsScrollEnd: supportsScrollEnd.current, atBottom: isChatViewportAtBottom(viewport),
      positionChanged: chatUserScrollChanged(before, viewport),
    });
    userScrolling.current = isChatUserScrolling(gesture.current);
    if (scrollRef.current) setChatScrollGestureHold(scrollRef.current, { touching: gesture.current.touching, scrollbarDrag: gesture.current.scrollbarDrag });
    setOwned(userScrolling.current);
    if (startsMoving) onStart.current({ awayFromBottom: direction < 0 });
    if (DEV_BUILD) chatTraceEdge(sessionKey, "gesture", [2, packGesture(gesture.current), gesture.current.stationaryFrames]);
  }, [onStart, scrollRef, userScrolling, sessionKey]);

  useLayoutEffect(() => {
    reset();
    const el = scrollRef.current;
    if (!el || !active) return;
    setChatScrollRest(el, null);
    const doc = el.ownerDocument;
    const view = doc.defaultView;
    supportsScrollEnd.current = "onscrollend" in el;
    let stopTrace: (() => void) | undefined;
    let touchStartTop: number | null = null;
    let touchPoint: { id: number; y: number } | null = null;
    const touchTargets = new Set<EventTarget>();
    let pointerStartTop: number | null = null;
    let pointerY: number | null = null;
    let frame: number | null = null;
    let frameTop = chatNativeScrollTop(el);
    const movedSince = (nativeTop: number | null) => {
      if (nativeTop == null) return false;
      return chatUserScrollChanged({
        scrollTop: el.scrollTop + nativeTop - chatNativeScrollTop(el),
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }, el);
    };
    const watchMotion = () => {
      if (frame != null || !shouldObserveChatScrollMotion(gesture.current, supportsScrollEnd.current)) return;
      frameTop = chatNativeScrollTop(el);
      frame = window.requestAnimationFrame(observeMotion);
    };
    const observeMotion = () => {
      frame = null;
      if (!shouldObserveChatScrollMotion(gesture.current, supportsScrollEnd.current)) return;
      transition("frame", Math.abs(chatNativeScrollTop(el) - frameTop) > 0.5);
      watchMotion();
    };
    const transition = (
      event: ChatScrollGestureEvent,
      positionChanged = false,
      towardBottom = false,
      canMove?: boolean,
      onScrollbar?: boolean,
    ) => {
      const wasScrolling = userScrolling.current;
      if (event === "wheel" || event === "keydown") {
        setChatScrollDirection(el, towardBottom ? 1 : canMove !== false ? -1 : 0, towardBottom && canMove === false);
      } else if (event === "touchstart" || event === "pointerdown") setChatScrollDirection(el, 0);
      gesture.current = chatScrollGestureAfterEvent(gesture.current, event, {
        supportsScrollEnd: supportsScrollEnd.current,
        atBottom: isChatViewportAtBottom(el),
        positionChanged,
        towardBottom,
        canMove,
        onScrollbar,
      });
      userScrolling.current = isChatUserScrolling(gesture.current);
      setChatScrollGestureHold(el, { touching: gesture.current.touching, scrollbarDrag: gesture.current.scrollbarDrag });
      setOwned(userScrolling.current);
      if (DEV_BUILD) {
        chatTraceEdge(sessionKey, "gesture", [TRACE_EVENT_ORDER.indexOf(event), packGesture(gesture.current), gesture.current.stationaryFrames]);
        if (event === "touchend" || event === "scrollend") chatTraceEdge(sessionKey, event);
      }
      if (event !== "frame" || (wasScrolling && !userScrolling.current)) chatScrollDiagnostic(sessionKey, "gesture", {
        event, supportsScrollEnd: supportsScrollEnd.current, owned: userScrolling.current, scrollTop: el.scrollTop,
      });
      const awayFromBottom = (event === "wheel" || event === "keydown")
        && !towardBottom
        && canMove !== false;
      if (!wasScrolling && userScrolling.current) onStart.current({ awayFromBottom });
      else if (awayFromBottom) onStart.current({ awayFromBottom: true, detachOnly: true });
      if (wasScrolling && !userScrolling.current) onEnd.current();
      if (!userScrolling.current && (wasScrolling || event === "scrollend")) setChatScrollDirection(el, 0);
    };
    const start = (event: TouchEvent) => {
      if (event.target && !touchTargets.has(event.target)) {
        touchTargets.add(event.target);
        event.target.addEventListener("touchend", end, { passive: true });
        event.target.addEventListener("touchcancel", end, { passive: true });
      }
      if (DEV_BUILD) { stopTrace?.(); stopTrace = startChatGestureTrace(sessionKey, el, () => gesture.current); }
      touchStartTop = chatNativeScrollTop(el);
      const touch = event.touches?.length === 1 ? event.touches[0] : null;
      touchPoint = touch ? { id: touch.identifier, y: touch.clientY } : null;
      touchStartedAt.current = performance.now();
      transition("touchstart");
    };
    const touchMove = (event: TouchEvent) => {
      const touch = event.touches?.length === 1 ? event.touches[0] : null;
      if (!touch || !touchPoint || touch.identifier !== touchPoint.id) {
        touchPoint = null;
        setChatScrollDirection(el, 0);
        return;
      }
      const delta = touchPoint.y - touch.clientY;
      touchPoint.y = touch.clientY;
      if (delta === 0) return;
      const direction = innerScrollConsumesDirection(el, event.composedPath(), delta) ? 0 : delta < 0 ? -1 : 1;
      setChatScrollDirection(el, direction);
    };
    const removeTouchListeners = () => {
      for (const target of touchTargets) {
        target.removeEventListener("touchend", end);
        target.removeEventListener("touchcancel", end);
      }
      touchTargets.clear();
    };
    const end = () => {
      if (touchStartTop == null) return;
      removeTouchListeners();
      const moved = movedSince(touchStartTop);
      touchStartTop = null;
      touchPoint = null;
      lastTouchMs.current = touchStartedAt.current == null ? 0 : performance.now() - touchStartedAt.current;
      touchStartedAt.current = null;
      transition("touchend", moved);
      watchMotion();
    };
    const pointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.button !== 0) return;
      lastTouchMs.current = 0;
      pointerStartTop = chatNativeScrollTop(el);
      pointerY = event.clientY;
      const onScrollbar = event.target === el && isPointerOnChatScrollbar(
        el.getBoundingClientRect(),
        {
          clientLeft: el.clientLeft,
          clientTop: el.clientTop,
          clientWidth: el.clientWidth,
          clientHeight: el.clientHeight,
          offsetWidth: el.offsetWidth,
          offsetHeight: el.offsetHeight,
        },
        { clientX: event.clientX, clientY: event.clientY },
      );
      transition("pointerdown", false, false, undefined, onScrollbar);
    };
    const releasePointerDown = () => {
      if (!gesture.current.pointerDown) return;
      const moved = movedSince(pointerStartTop);
      pointerStartTop = null;
      transition("pointerup", moved);
      watchMotion();
    };
    const pointerCancel = () => {
      if (!gesture.current.pointerDown) return;
      const moved = movedSince(pointerStartTop);
      if (!gesture.current.scrollbarDrag) pointerStartTop = null;
      transition("pointercancel", moved);
      watchMotion();
    };
    const pointerMove = (event: MouseEvent) => {
      if (!gesture.current.pointerDown) return;
      if (event.buttons === 0) { releasePointerDown(); return; }
      if (gesture.current.scrollbarDrag && pointerY != null && event.clientY !== pointerY) {
        const direction = event.clientY < pointerY ? -1 : 1;
        setChatScrollDirection(el, direction);
      }
      pointerY = event.clientY;
    };
    const wheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.deltaY === 0 || event.ctrlKey) return;
      if (innerScrollConsumesDirection(el, event.composedPath(), event.deltaY)) return;
      lastTouchMs.current = 0;
      transition("wheel", false, event.deltaY > 0, chatInnerScrollConsumesWheel(el, event.deltaY));
      watchMotion();
    };
    const mouseDown = (event: MouseEvent) => {
      if (gesture.current.pointerDown || gesture.current.touching || event.button !== 0 || event.target !== el) return;
      const onScrollbar = isPointerOnChatScrollbar(
        el.getBoundingClientRect(),
        {
          clientLeft: el.clientLeft,
          clientTop: el.clientTop,
          clientWidth: el.clientWidth,
          clientHeight: el.clientHeight,
          offsetWidth: el.offsetWidth,
          offsetHeight: el.offsetHeight,
        },
        { clientX: event.clientX, clientY: event.clientY },
      );
      if (!onScrollbar) return;
      lastTouchMs.current = 0;
      pointerStartTop = chatNativeScrollTop(el);
      pointerY = event.clientY;
      transition("pointerdown", false, false, undefined, true);
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (!view || !(target instanceof view.Node) || !el.contains(target)) return;
      const direction = chatScrollKeyDirection(event.code, event.shiftKey);
      if (direction === 0) return;
      if (target instanceof view.HTMLElement) {
        if (target.isContentEditable || target.closest(EDITABLE_SELECTOR)) return;
        if (event.code === "Space" && target.closest(SPACE_INTERACTIVE_SELECTOR)) return;
      }
      if (innerScrollConsumesDirection(el, event.composedPath(), direction)) return;
      const instant = chatInstantScrollKey(event.code, event.shiftKey);
      if (instant != null && onInstantKey?.current && !gesture.current.pointerDown && !gesture.current.touching) {
        if (target instanceof view.HTMLElement && target.closest(INSTANT_SCROLL_WIDGET_SELECTOR)) return;
        lastTouchMs.current = 0;
        if (onInstantKey.current(instant)) event.preventDefault();
        return;
      }
      lastTouchMs.current = 0;
      transition("keydown", false, direction > 0, chatInnerScrollConsumesWheel(el, direction));
      watchMotion();
    };
    const scrollEnd = () => {
      if (gesture.current.scrollbarDrag && gesture.current.observedScroll) pointerStartTop = null;
      transition("scrollend");
    };
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", touchMove, { passive: true });
    doc.addEventListener("touchend", end, { passive: true });
    doc.addEventListener("touchcancel", end, { passive: true });
    el.addEventListener("pointerdown", pointerDown, { passive: true });
    el.addEventListener("mousedown", mouseDown, { passive: true });
    doc.addEventListener("pointerup", releasePointerDown, { passive: true });
    doc.addEventListener("mouseup", releasePointerDown, { passive: true });
    doc.addEventListener("pointercancel", pointerCancel, { passive: true });
    doc.addEventListener("pointermove", pointerMove, { passive: true });
    doc.addEventListener("mousemove", pointerMove, { passive: true });
    view?.addEventListener("blur", releasePointerDown);
    el.addEventListener("wheel", wheel, { passive: true });
    doc.addEventListener("keydown", keyDown);
    el.addEventListener("scrollend", scrollEnd, { passive: true });
    return () => {
      removeTouchListeners();
      el.removeEventListener("touchstart", start);
      el.removeEventListener("touchmove", touchMove);
      doc.removeEventListener("touchend", end);
      doc.removeEventListener("touchcancel", end);
      el.removeEventListener("pointerdown", pointerDown);
      el.removeEventListener("mousedown", mouseDown);
      doc.removeEventListener("pointerup", releasePointerDown);
      doc.removeEventListener("mouseup", releasePointerDown);
      doc.removeEventListener("pointercancel", pointerCancel);
      doc.removeEventListener("pointermove", pointerMove);
      doc.removeEventListener("mousemove", pointerMove);
      view?.removeEventListener("blur", releasePointerDown);
      el.removeEventListener("wheel", wheel);
      doc.removeEventListener("keydown", keyDown);
      el.removeEventListener("scrollend", scrollEnd);
      if (frame != null) window.cancelAnimationFrame(frame);
      if (DEV_BUILD) stopTrace?.();
      setChatScrollDirection(el, 0);
      reset();
    };
  }, [active, onEnd, onInstantKey, onStart, reset, scrollRef, sessionKey, userScrolling]);

  return { userScrolling, owned, reset, recordScroll, holding, held };
}
