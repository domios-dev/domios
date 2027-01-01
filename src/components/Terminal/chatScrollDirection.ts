import type { ChatViewportGeometry } from "./chatViewport";
import { chatViewportLayoutChanged } from "./chatScrollDecisions";

export type ChatScrollDirection = -1 | 0 | 1;

interface DirectionEvidence {
  direction: ChatScrollDirection;
  pendingDown: ChatViewportGeometry | null;
}

const directions = new WeakMap<HTMLElement, DirectionEvidence>();

export function setChatScrollDirection(el: HTMLElement, direction: ChatScrollDirection, pendingDown = false): void {
  if (direction === 0) { directions.delete(el); return; }
  directions.set(el, {
    direction,
    pendingDown: pendingDown ? { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight } : null,
  });
}

export function clearPendingChatScrollDirection(el: HTMLElement): void {
  if (directions.get(el)?.pendingDown) directions.delete(el);
}

export function chatScrollDirection(el: HTMLElement): ChatScrollDirection {
  const evidence = directions.get(el);
  if (!evidence || evidence.pendingDown) return 0;
  return evidence.direction;
}

export function resolveChatScrollDirection(el: HTMLElement, nativeDelta: number, layoutChanged: boolean, programmatic: boolean): ChatScrollDirection {
  const evidence = directions.get(el);
  if (!evidence?.pendingDown) return evidence?.direction ?? 0;
  if (programmatic || layoutChanged || chatViewportLayoutChanged(evidence.pendingDown, el)) {
    directions.delete(el);
    return 0;
  }
  if (nativeDelta > 0) {
    evidence.pendingDown = null;
    return 1;
  }
  if (nativeDelta < 0) directions.delete(el);
  return 0;
}
