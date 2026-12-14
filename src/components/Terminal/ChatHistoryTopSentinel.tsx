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
import { chatScrollKeyDirection } from "./chatScrollGesture";

/** Wheel events further apart than this belong to different gestures; momentum sends them every frame. */
const WHEEL_GESTURE_GAP_MS = 150;

export type ChatHistoryLoadSource = "sentinel" | "manual";

export interface ChatHistoryTopSentinelProps {
  scrollRef: RefObject<HTMLDivElement | null>;
  active: boolean;
  railsVisible: boolean;
  hasMore: boolean;
  loading: boolean;
  stalled: boolean;
  /** The last step ended at its limit or failed; the reader decides whether to look further. */
  resting?: boolean;
  /** The reader paged all the way back to the first message. */
  beginning?: boolean;
  /** The reader paged back to the oldest message still kept; earlier ones are gone. */
  olderLost?: boolean;
  olderMessageLabel: string;
  progressLabel?: string;
  sessionKey: string;
  userScrollingRef?: RefObject<boolean>;
  /** The reader scrolled up by hand, which also asks a resting history to go on. */
  onReadUp?: () => void;
  /** Answers false when there was nothing to start. */
  onLoadOlder: (source: ChatHistoryLoadSource) => boolean | void;
  createObserver?: HistorySentinelObserverFactory;
}

function useChatHistorySentinel({
  scrollRef,
  sentinelRef,
  mounted,
  sessionKey,
  config,
  userScrollingRef,
  onReadUp,
  onLoad,
  createObserver,
}: Pick<ChatHistoryTopSentinelProps, "scrollRef" | "sessionKey" | "userScrollingRef" | "onReadUp" | "createObserver"> & {
  sentinelRef: RefObject<HTMLDivElement | null>;
  mounted: boolean;
  config: ChatHistorySentinelConfig;
  onLoad: () => boolean | void;
}) {
  const controllerRef = useRef<HistorySentinelController | null>(null);
  /** A gesture began since the history came to rest; the momentum of an earlier one asks for nothing. */
  const newGestureRef = useRef(false);
  const wheelAtRef = useRef(-Infinity);
  const latestConfigRef = useRef(config);
  latestConfigRef.current = config;
  const latestOnLoad = useLatestCallback(onLoad, []);
  const latestOnReadUp = useLatestCallback(() => onReadUp?.(), []);

  useEffect(() => {
    if (!mounted) return;
    const target = sentinelRef.current;
    if (!target) return;
    const controller = createHistorySentinelController({
      root: scrollRef.current,
      target,
      config: latestConfigRef.current,
      onLoad: latestOnLoad,
      createObserver,
    });
    controllerRef.current = controller;
    const scroller = scrollRef.current;
    let top = scroller?.scrollTop ?? 0;
    const onScroll = () => {
      const up = scroller!.scrollTop < top;
      top = scroller!.scrollTop;
      if (up && userScrollingRef?.current) readUp();
      controller.ask();
    };
    const readUp = () => { if (newGestureRef.current) latestOnReadUp(); };
    const onPointer = () => { newGestureRef.current = true; };
    // At the very top nothing scrolls any more, so the wheel and the keys speak for the reader.
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      if (event.timeStamp - wheelAtRef.current > WHEEL_GESTURE_GAP_MS) newGestureRef.current = true;
      wheelAtRef.current = event.timeStamp;
      if (event.deltaY < 0 && scroller!.scrollTop <= 0) readUp();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.target !== scroller || chatScrollKeyDirection(event.code, event.shiftKey) >= 0) return;
      if (!event.repeat) newGestureRef.current = true;
      readUp();
    };
    scroller?.addEventListener("pointerdown", onPointer, { passive: true });
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    scroller?.addEventListener("wheel", onWheel, { passive: true });
    scroller?.addEventListener("keydown", onKey);
    return () => {
      scroller?.removeEventListener("pointerdown", onPointer);
      scroller?.removeEventListener("scroll", onScroll);
      scroller?.removeEventListener("wheel", onWheel);
      scroller?.removeEventListener("keydown", onKey);
      controller.dispose();
      controllerRef.current = null;
    };
  }, [createObserver, latestOnLoad, latestOnReadUp, mounted, scrollRef, sentinelRef, sessionKey, userScrollingRef]);

  const { active, hasMore, loading, paused, focusSuspended, stalled } = config;
  useLayoutEffect(() => {
    if (paused) newGestureRef.current = false;
  }, [paused]);
  useEffect(() => {
    controllerRef.current?.update({ active, hasMore, loading, paused, focusSuspended, stalled });
  }, [active, hasMore, loading, paused, focusSuspended, stalled]);

  return controllerRef;
}

export const ChatHistoryTopSentinel = memo(function ChatHistoryTopSentinel({
  scrollRef,
  active,
  railsVisible,
  hasMore,
  loading,
  stalled,
  resting = false,
  beginning = false,
  olderLost = false,
  olderMessageLabel,
  progressLabel = "Loading earlier messages",
  sessionKey,
  userScrollingRef,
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
  const controllerRef = useChatHistorySentinel({
    userScrollingRef,
    onReadUp,
    scrollRef,
    sentinelRef,
    mounted: showHistoryRail,
    sessionKey,
    config: sentinelConfig,
    onLoad: () => onLoadOlder("sentinel"),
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
      <p className="py-2 text-center text-[11px] text-[var(--ct-muted-fg)]" data-testid="chat-history-beginning">
        {olderLost ? "Older messages are no longer available" : "Beginning of the conversation"}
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
          <div className={resting ? "relative" : "sr-only focus-within:not-sr-only"}>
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
