import type { ChatViewportGeometry, ChatViewportMode } from "./chatViewport";
import type { ChatScrollDirection } from "./chatScrollDirection";

export interface ChatViewportNotice extends ChatViewportGeometry {
  pinned: boolean;
}

/** Only a write that moved nothing leaves nothing new to read: a moved scroll position is always reported, since the
 *  window may have read other geometry since the last notice; an unmoved one is reported once sizes or follow mode change. */
export function shouldNotifyChatViewportChange(previous: ChatViewportNotice | null, next: ChatViewportNotice, moved: boolean): boolean {
  return moved
    || previous == null
    || previous.scrollTop !== next.scrollTop
    || chatViewportLayoutChanged(previous, next)
    || previous.pinned !== next.pinned;
}

export function chatViewportLayoutChanged(before: ChatViewportGeometry, after: ChatViewportGeometry): boolean {
  return before.scrollHeight !== after.scrollHeight || before.clientHeight !== after.clientHeight;
}

export function shouldCaptureChatAnchor(before: ChatViewportGeometry, after: ChatViewportGeometry, userScrolling = false): boolean {
  return (!chatViewportLayoutChanged(before, after) || (userScrolling && chatUserScrollChanged(before, after)))
    && Math.abs(after.scrollTop - before.scrollTop) >= 1
    && after.scrollTop < after.scrollHeight - after.clientHeight - 1;
}

export function chatLayoutScrollTarget(mode: ChatViewportMode, viewport: ChatViewportGeometry, anchorTop: number | null): number {
  return mode === "pinned" ? viewport.scrollHeight : anchorTop ?? viewport.scrollTop;
}

// Rounded scrollHeight and clientHeight put the browser's device-pixel bottom up to 1px either side of their difference.
export const CHAT_TAIL_TOLERANCE_PX = 1;

export function chatTailGap(viewport: ChatViewportGeometry): number {
  return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
}

export function shouldKeepChatTailForUpwardStep(previous: ChatViewportGeometry, nativeDelta: number, direction: ChatScrollDirection): boolean {
  return direction !== -1 && nativeDelta < 0 && nativeDelta >= -CHAT_TAIL_TOLERANCE_PX
    && chatTailGap(previous) < CHAT_TAIL_TOLERANCE_PX;
}

/** A tail request overshoots so the browser clamps it to its exact bottom; it is skipped at or past the rounded bottom. */
export function chatScrollWriteTarget(viewport: ChatViewportGeometry, requested: number, userScrolling: boolean): number | null {
  if (userScrolling || !Number.isFinite(requested)) return null;
  const max = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  if (requested >= max) return chatTailGap(viewport) <= 0 ? null : viewport.scrollHeight;
  const target = Math.max(0, requested);
  return Math.abs(target - viewport.scrollTop) < CHAT_TAIL_TOLERANCE_PX ? null : target;
}

// Native anchoring resumes for a detached reader only after gesture ownership ends.
export function chatOverflowAnchor(mode: ChatViewportMode): "none" | "auto" {
  return mode === "pinned" ? "none" : "auto";
}

export function chatUserScrollChanged(before: ChatViewportGeometry, after: ChatViewportGeometry): boolean {
  const max = Math.max(0, after.scrollHeight - after.clientHeight);
  const clampedTop = Math.max(0, Math.min(before.scrollTop, max));
  return after.scrollTop >= 0 && after.scrollTop <= max && Math.abs(after.scrollTop - clampedTop) > 0.5;
}

export function chatInnerScrollConsumesWheel(viewport: ChatViewportGeometry, deltaY: number): boolean {
  if (!Number.isFinite(deltaY) || deltaY === 0) return false;
  const max = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  const top = Math.max(0, Math.min(viewport.scrollTop, max));
  return deltaY < 0 ? top >= CHAT_TAIL_TOLERANCE_PX : max - top >= CHAT_TAIL_TOLERANCE_PX;
}

/** Reveals rows held back below a detached reading window only after scroll gesture ownership has released. */
export function shouldRevealNewerChatRows({
  mode,
  newerCount,
  userScrolling,
  gestureOwned,
  atBottom,
}: {
  mode: ChatViewportMode;
  newerCount: number;
  userScrolling: boolean;
  gestureOwned: boolean;
  atBottom: boolean;
}): boolean {
  return mode === "detached" && newerCount > 0 && !userScrolling && !gestureOwned && atBottom;
}

export type ChatStartSeekAction = "idle" | "wait" | "load" | "settle";

export interface ChatStartSeekState {
  seeking: boolean;
  active: boolean;
  loading: boolean;
  userScrolling: boolean;
  hasOlderHistory: boolean;
  olderHistoryLoading: boolean;
  olderHistoryStopped: boolean;
}

/** Decides whether an active Home seek waits on an in-flight read, loads the next older page, or settles at row zero. */
export function nextChatStartSeekAction({
  seeking,
  active,
  loading,
  userScrolling,
  hasOlderHistory,
  olderHistoryLoading,
  olderHistoryStopped,
}: ChatStartSeekState): ChatStartSeekAction {
  if (!seeking || !active || loading || userScrolling) return "idle";
  if (olderHistoryLoading) return "wait";
  if (hasOlderHistory && !olderHistoryStopped) return "load";
  return "settle";
}
