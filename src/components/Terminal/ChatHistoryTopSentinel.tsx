import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { DeferredLoader } from "@codeterm/chat-ui/DeferredLoader";
import { useLatestCallback } from "../../hooks/useLatestCallback";
import { ActivityDots } from "../shared/ActivityDots";
import { BusyState } from "../shared/BusyState";
import { Button } from "../shared/Button";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import {
  createHistorySentinelController,
  type ChatHistorySentinelConfig,
  type HistorySentinelController,
  type HistorySentinelObserverFactory,
} from "./chatHistorySentinelModel";
import { chatNativeScrollTop, hasUnfoldedChatOlderDrift, isProgrammaticScrollWrite, subscribeChatOlderDriftFold } from "./chatViewport";
import { chatScrollKeyDirection } from "./chatScrollGesture";
import { t } from "../../i18n";

/** Wheel events further apart than this belong to different gestures; momentum sends them every frame. */
const WHEEL_GESTURE_GAP_MS = 150;
/** While still following the tail, opening auto-fill loads until 2 screens sit above the viewport (3x height). */
const OPENING_FILL_VIEWPORTS = 3;

export type ChatHistoryLoadSource = "sentinel" | "scroll" | "manual" | "short_fill";

/** Whether a top-sentinel request is an automatic viewport fill rather than manual scroll-back. */
export function isAutoFillLoadSource(source: ChatHistoryLoadSource, followTail: boolean): boolean {
  return source === "short_fill" || (source === "sentinel" && followTail);
}

export interface ChatHistoryTopSentinelProps {
  scrollRef: RefObject<HTMLDivElement | null>;
  active: boolean;
  railsVisible: boolean;
  hasMore: boolean;
  loading: boolean;
  stalled: boolean;
  /** The last step ended at its limit or failed; the reader decides whether to look further. */
  resting?: boolean;
  /** Initial auto-fill spent its budget while the viewport may still be short. */
  fillExhausted?: boolean;
  /** The reader paged all the way back to the first message. */
  beginning?: boolean;
  /** The reader paged back to the oldest message still kept; earlier ones are gone. */
  olderLost?: boolean;
  olderMessageLabel: string;
  progressLabel?: string;
  sessionKey: string;
  followTailRef?: RefObject<boolean>;
  userScrollingRef?: RefObject<boolean>;
  gestureOwned?: boolean;
  /** The reader scrolled up by hand, which also asks a resting history to go on. */
  onReadUp?: () => void;
  /** Answers false when there was nothing to start. */
  onLoadOlder: (source: ChatHistoryLoadSource) => boolean | void;
  createObserver?: HistorySentinelObserverFactory;
}

function entryBlockSize(entry: ResizeObserverEntry): number {
  const box = Array.isArray(entry.borderBoxSize) ? entry.borderBoxSize[0] : entry.borderBoxSize;
  return box?.blockSize ?? entry.contentRect?.height ?? 0;
}

function useChatHistorySentinel({
  scrollRef,
  sentinelRef,
  mounted,
  sessionKey,
  config,
  fillExhausted,
  followTailRef,
  userScrollingRef,
  gestureOwned,
  onReadUp,
  onLoad,
  createObserver,
}: Pick<ChatHistoryTopSentinelProps, "scrollRef" | "sessionKey" | "followTailRef" | "userScrollingRef" | "gestureOwned" | "onReadUp" | "createObserver"> & {
  sentinelRef: RefObject<HTMLDivElement | null>;
  mounted: boolean;
  config: ChatHistorySentinelConfig;
  fillExhausted: boolean;
  onLoad: (source: ChatHistoryLoadSource) => boolean | void;
}) {
  const controllerRef = useRef<HistorySentinelController | null>(null);
  /** A gesture began since the history came to rest; the momentum of an earlier one asks for nothing. */
  const newGestureRef = useRef(false);
  const readUpDuringGestureRef = useRef(false);
  const wheelAtRef = useRef(-Infinity);
  const latestConfigRef = useRef(config);
  latestConfigRef.current = config;
  const latestOnLoad = useLatestCallback(onLoad, []);
  const latestOnReadUp = useLatestCallback(() => onReadUp?.(), []);
  const [cannotScroll, setCannotScroll] = useState(false);
  const [shortIdle, setShortIdle] = useState(false);
  const shortRef = useRef(false);
  const lastContentRef = useRef(-1);
  const prevStateRef = useRef({ loading: config.loading, active: config.active });

  const needsShortFill = (viewportHeight: number, contentHeight: number): boolean => {
    if (viewportHeight <= 0) return false;
    if (contentHeight <= viewportHeight + 1) return true;
    return Boolean(followTailRef?.current) && contentHeight < viewportHeight * OPENING_FILL_VIEWPORTS;
  };

  const tryFillShort = useLatestCallback(() => {
    const current = latestConfigRef.current;
    if (!shortRef.current || !current.active || !current.hasMore || current.loading || current.paused || current.stalled || fillExhausted) return;
    const scroller = scrollRef.current;
    if (!scroller || scroller.clientHeight <= 0) return;
    if (!needsShortFill(scroller.clientHeight, scroller.scrollHeight)) {
      shortRef.current = false;
      setCannotScroll(false);
      setShortIdle(false);
      return;
    }
    const started = latestOnLoad("short_fill") !== false;
    setShortIdle(!started);
  }, [scrollRef]);

  const handleSentinelLoad = useLatestCallback((source?: "scroll") => {
    const scroller = scrollRef.current;
    const isShort = scroller && scroller.clientHeight > 0
      ? needsShortFill(scroller.clientHeight, scroller.scrollHeight)
      : shortRef.current;
    const loadSource: ChatHistoryLoadSource = source ?? (isShort ? "short_fill" : "sentinel");
    if (loadSource !== "short_fill" && !followTailRef?.current && hasUnfoldedChatOlderDrift(scroller)) return false;
    const started = latestOnLoad(loadSource) !== false;
    if (isShort) setShortIdle(!started);
    return started;
  }, [followTailRef, scrollRef]);

  useEffect(() => {
    if (!mounted) return;
    const target = sentinelRef.current;
    if (!target) return;
    const controller = createHistorySentinelController({
      root: scrollRef.current,
      target,
      config: latestConfigRef.current,
      onLoad: handleSentinelLoad,
      createObserver,
    });
    controllerRef.current = controller;
    const scroller = scrollRef.current;
    let top = scroller ? chatNativeScrollTop(scroller) : 0;
    let touch: { id: number; y: number } | null = null;
    const onScroll = () => {
      const nativeTop = chatNativeScrollTop(scroller!);
      const up = !isProgrammaticScrollWrite(scroller!) && nativeTop < top;
      top = nativeTop;
      if (up && userScrollingRef?.current) {
        readUpDuringGestureRef.current = true;
        readUp();
      }
      controller.ask();
    };
    const readUp = () => {
      if (!newGestureRef.current || !latestConfigRef.current.paused) return;
      newGestureRef.current = false;
      latestOnReadUp();
    };
    const onPointer = () => { newGestureRef.current = true; };
    const requestAtTop = () => {
      readUp();
      controller.ask("scroll");
    };
    const onTouchStart = (event: TouchEvent) => {
      const finger = event.touches.length === 1 ? event.touches[0] : null;
      touch = finger ? { id: finger.identifier, y: finger.clientY } : null;
      newGestureRef.current = true;
    };
    const onTouchMove = (event: TouchEvent) => {
      const finger = event.touches.length === 1 ? event.touches[0] : null;
      if (!finger || !touch || finger.identifier !== touch.id) return;
      const up = finger.clientY > touch.y;
      touch.y = finger.clientY;
      if (up && scroller!.scrollTop <= 0) requestAtTop();
    };
    // At the top edge an upward input may never produce a scroll event.
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.defaultPrevented) return;
      if (event.timeStamp - wheelAtRef.current > WHEEL_GESTURE_GAP_MS) newGestureRef.current = true;
      wheelAtRef.current = event.timeStamp;
      if (event.deltaY < 0 && scroller!.scrollTop <= 0) requestAtTop();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.target !== scroller || chatScrollKeyDirection(event.code, event.shiftKey) >= 0) return;
      if (!event.repeat) newGestureRef.current = true;
      if (scroller!.scrollTop <= 0) requestAtTop();
      else readUp();
    };
    const unsubscribeFold = scroller
      ? subscribeChatOlderDriftFold(scroller, () => {
          if (scroller.clientHeight <= 0) return;
          if (scroller.scrollTop <= scroller.clientHeight * 2) controller.ask(undefined, true);
          else controller.reobserve();
        })
      : undefined;
    scroller?.addEventListener("pointerdown", onPointer, { passive: true });
    scroller?.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller?.addEventListener("touchmove", onTouchMove, { passive: true });
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    scroller?.addEventListener("wheel", onWheel, { passive: true });
    scroller?.addEventListener("keydown", onKey);
    return () => {
      unsubscribeFold?.();
      scroller?.removeEventListener("pointerdown", onPointer);
      scroller?.removeEventListener("touchstart", onTouchStart);
      scroller?.removeEventListener("touchmove", onTouchMove);
      scroller?.removeEventListener("scroll", onScroll);
      scroller?.removeEventListener("wheel", onWheel);
      scroller?.removeEventListener("keydown", onKey);
      controller.dispose();
      controllerRef.current = null;
      readUpDuringGestureRef.current = false;
    };
  }, [createObserver, handleSentinelLoad, latestOnReadUp, mounted, scrollRef, sentinelRef, sessionKey, userScrollingRef]);

  // Derived short-viewport tracking: watches scroller & content sizes using ResizeObserver entry sizes only,
  // doing zero work on streamed updates while the chat can scroll.
  useEffect(() => {
    shortRef.current = false;
    lastContentRef.current = -1;
    setCannotScroll(false);
    setShortIdle(false);
    if (!mounted) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const content = scroller.children.length === 1 ? scroller.firstElementChild : null;
    let viewportHeight = scroller.clientHeight;
    let contentHeight = viewportHeight > 0 ? scroller.scrollHeight : 0;
    const syncShort = (nextViewport: number, nextContent: number) => {
      const nextCannotScroll = nextViewport > 0 && nextContent <= nextViewport + 1;
      const nextShort = needsShortFill(nextViewport, nextContent);
      const wasShort = shortRef.current;
      const contentChanged = nextContent !== lastContentRef.current;
      lastContentRef.current = nextContent;
      shortRef.current = nextShort;
      setCannotScroll(nextCannotScroll);
      if (!nextShort) {
        if (wasShort) setShortIdle(false);
        return;
      }
      if (!wasShort || contentChanged) tryFillShort();
    };
    if (viewportHeight > 0) syncShort(viewportHeight, contentHeight);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      let updated = false;
      for (const entry of entries) {
        if (entry.target === scroller) {
          viewportHeight = entry.contentRect?.height ?? entryBlockSize(entry);
          updated = true;
        } else if (content && entry.target === content) {
          contentHeight = entryBlockSize(entry);
          updated = true;
        }
      }
      if (!updated) return;
      if (!content && viewportHeight > 0) contentHeight = scroller.scrollHeight;
      syncShort(viewportHeight, contentHeight);
    });
    observer.observe(scroller);
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [followTailRef, mounted, scrollRef, sessionKey, tryFillShort]);

  const { active, hasMore, loading, paused, focusSuspended, stalled } = config;
  useLayoutEffect(() => {
    if (paused) newGestureRef.current = false;
  }, [paused]);
  useLayoutEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = { loading, active };
    if (loading) setShortIdle(false);
    controllerRef.current?.update({ active, hasMore, loading, paused, focusSuspended, stalled });
    if (shortRef.current && ((prev.loading && !loading) || (!prev.active && active))) {
      tryFillShort();
    }
  }, [active, hasMore, loading, paused, focusSuspended, stalled, tryFillShort]);
  useEffect(() => {
    if (gestureOwned || !readUpDuringGestureRef.current) return;
    readUpDuringGestureRef.current = false;
    controllerRef.current?.ask("scroll");
  }, [gestureOwned]);

  const scroller = cannotScroll ? scrollRef.current : null;
  const stillShort = cannotScroll
    && !(scroller && scroller.clientHeight > 0 && scroller.scrollHeight > scroller.clientHeight + 1);
  return { controllerRef, showShortButton: stillShort && (shortIdle || fillExhausted) && !loading };
}

export const ChatHistoryTopSentinel = memo(function ChatHistoryTopSentinel({
  scrollRef,
  active,
  railsVisible,
  hasMore,
  loading,
  stalled,
  resting = false,
  fillExhausted = false,
  beginning = false,
  olderLost = false,
  olderMessageLabel,
  progressLabel = "Loading earlier messages",
  sessionKey,
  followTailRef,
  userScrollingRef,
  gestureOwned,
  onReadUp,
  onLoadOlder,
  createObserver,
}: ChatHistoryTopSentinelProps) {
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const [buttonFocused, setButtonFocused] = useState(false);
  const buttonFocusedRef = useRef(false);
  const showHistoryRail = railsVisible && hasMore;
  const previousShowHistoryRailRef = useRef(showHistoryRail);
  const sentinelConfig: ChatHistorySentinelConfig = {
    active: active && railsVisible,
    hasMore,
    loading,
    paused: resting,
    focusSuspended: buttonFocused,
    stalled,
  };
  const sentinelConfigRef = useRef(sentinelConfig);
  sentinelConfigRef.current = sentinelConfig;
  const { controllerRef, showShortButton } = useChatHistorySentinel({
    followTailRef,
    userScrollingRef,
    gestureOwned,
    onReadUp,
    scrollRef,
    sentinelRef,
    mounted: showHistoryRail,
    sessionKey,
    config: sentinelConfig,
    fillExhausted,
    onLoad: (source) => onLoadOlder(source),
    createObserver,
  });

  useLayoutEffect(() => {
    const wasShown = previousShowHistoryRailRef.current;
    previousShowHistoryRailRef.current = showHistoryRail;
    if (!wasShown || showHistoryRail || !buttonFocusedRef.current) return;
    buttonFocusedRef.current = false;
    setButtonFocused(false);
    const scroller = scrollRef.current;
    if (!scroller) return;
    const ownerDoc = scroller.ownerDocument;
    if (ownerDoc.activeElement && ownerDoc.activeElement !== ownerDoc.body) return;
    const target = scroller.querySelector<HTMLElement>("[data-message-id]") ?? scroller;
    target.focus({ preventScroll: true });
  }, [scrollRef, showHistoryRail]);

  if (railsVisible && !hasMore && (beginning || olderLost)) {
    return (
      <p className="flex h-8 w-full items-center justify-center text-center text-[11px] text-[var(--ct-muted-fg)]" data-testid="chat-history-beginning">
        {olderLost ? t("Older messages are no longer available") : t("Beginning of the conversation")}
      </p>
    );
  }
  if (!showHistoryRail && !stalled) return null;

  const focusedLoading = loading && buttonFocused;

  return (
    <div className="flex flex-col items-center">
      {showHistoryRail && (
        <div className="relative flex h-8 w-full items-center justify-center">
          <div
            ref={sentinelRef}
            aria-hidden="true"
            data-testid="chat-history-sentinel"
            className="pointer-events-none absolute inset-0"
          />
          <div className={!loading && (resting || showShortButton) ? "relative" : "sr-only focus-within:not-sr-only"}>
            <Button
              variant="ghost"
              size="sm"
              className="gap-2"
              data-testid="chat-load-older"
              aria-disabled={loading || undefined}
              aria-busy={focusedLoading || undefined}
              onFocus={() => {
                buttonFocusedRef.current = true;
                setButtonFocused(true);
                controllerRef.current?.update({ ...sentinelConfigRef.current, focusSuspended: true });
              }}
              onBlur={() => {
                buttonFocusedRef.current = false;
                setButtonFocused(false);
                controllerRef.current?.update({ ...sentinelConfigRef.current, focusSuspended: false });
              }}
              onClick={() => {
                if (!loading) onLoadOlder("manual");
              }}
            >
              {focusedLoading && (
                <ActivityDots
                  size="small"
                  tone="accent"
                  rhythm="work"
                  data-testid="chat-history-loading-inline"
                />
              )}
              {olderMessageLabel}
            </Button>
          </div>
          {loading && !buttonFocused && (
            <DeferredLoader
              state="present"
              className="pointer-events-none absolute inset-0 flex items-center justify-center"
            >
              <BusyState
                inline
                label={progressLabel}
                phase="work"
                dotSize="small"
                data-testid="chat-history-loading"
              />
            </DeferredLoader>
          )}
        </div>
      )}
      {stalled && (
        <div className="w-full py-1">
          <InlineErrorNotice error="Older history could not be read." operation="loading older messages" />
        </div>
      )}
    </div>
  );
});
