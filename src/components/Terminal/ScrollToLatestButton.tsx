import { memo, useRef, type MutableRefObject } from "react";
import { ArrowDown, ChevronDown } from "lucide-react";
import { t } from "../../i18n";
import { jumpTapAccepted } from "./chatJumpIntent";
import type { ChatTurnTailView } from "./chatTurnTailModel";
import { LiveTurnElapsed } from "./ChatLiveTail";
import { useChatTurnTailView } from "./useChatTurnTail";

interface Props {
  compact?: boolean;
  className?: string;
  testId: string;
  title?: string;
  onClick: () => void;
  gestureOwned?: boolean;
  userScrollingRef?: MutableRefObject<boolean>;
  liveTurn?: ChatTurnTailView | null;
}

export const ScrollToLatestButton = memo(function ScrollToLatestButton({
  compact = false,
  className = "",
  testId,
  title,
  onClick,
  gestureOwned = false,
  userScrollingRef,
  liveTurn = null,
}: Props) {
  const pill = liveTurn != null;
  const label = pill
    ? t("{label} — Scroll to latest", { label: liveTurn.fullText })
    : title ?? t("Scroll to latest");
  const beganIdle = useRef<boolean | null>(null);
  return (
    <button
      type="button"
      data-testid={testId}
      data-compact={compact && !pill ? true : undefined}
      data-live-pill={pill ? "true" : undefined}
      onPointerDown={() => { beganIdle.current = !(userScrollingRef?.current ?? gestureOwned); }}
      onPointerCancel={() => { beganIdle.current = null; }}
      onClick={(event) => {
        const allowed = !userScrollingRef || (!userScrollingRef.current
          && jumpTapAccepted((event.detail === 0 && beganIdle.current == null) || beganIdle.current === true));
        beganIdle.current = null;
        if (allowed) onClick();
      }}
      title={label}
      aria-label={label}
      className={`ct-scroll-latest ${gestureOwned ? "pointer-events-none" : "pointer-events-auto"} ${className}`}
    >
      {pill ? (
        <>
          <span className="ct-scroll-latest__text" data-tone={liveTurn.tone}>{liveTurn.fullText}</span>
          <LiveTurnElapsed startedAtMs={liveTurn.startedAtMs} className="ct-scroll-latest__time" />
          <ArrowDown size={13} className="ct-scroll-latest__arrow" aria-hidden />
        </>
      ) : (
        <ChevronDown size={compact ? 13 : 16} strokeWidth={2.2} />
      )}
    </button>
  );
});

/** Context-connected scroll-to-latest control for chat transcripts: morphs into the live turn pill while a turn runs. */
export const ChatScrollToLatestButton = memo(function ChatScrollToLatestButton(
  props: Omit<Props, "liveTurn">,
) {
  const liveTurn = useChatTurnTailView();
  return <ScrollToLatestButton {...props} liveTurn={liveTurn} />;
});
