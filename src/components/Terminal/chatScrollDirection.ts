import type { ChatViewportGeometry } from "./chatViewport";
import { chatViewportLayoutChanged } from "./chatScrollDecisions";

export type ChatScrollDirection = -1 | 0 | 1;

interface DirectionEvidence {
  direction: ChatScrollDirection;
  pendingDown: ChatViewportGeometry | null;
  rest: number | null;
}

const directions = new WeakMap<HTMLElement, DirectionEvidence>();

function scrollEvidence(el: HTMLElement): DirectionEvidence {
  let evidence = directions.get(el);
  if (!evidence) {
    evidence = { direction: 0, pendingDown: null, rest: null };
    directions.set(el, evidence);
  }
  return evidence;
}

export function setChatScrollRest(el: HTMLElement, nativeTop: number | null): void {
  scrollEvidence(el).rest = nativeTop;
}

export function chatScrollLift(el: HTMLElement, nativeTop: number, previousNativeTop = nativeTop, layoutChanged = false): number {
  const evidence = scrollEvidence(el);
  if (layoutChanged) evidence.rest = nativeTop;
  evidence.rest ??= previousNativeTop;
  return evidence.rest - nativeTop;
}

export function setChatScrollDirection(el: HTMLElement, direction: ChatScrollDirection, pendingDown = false): void {
  const evidence = scrollEvidence(el);
  evidence.direction = direction;
  evidence.pendingDown = pendingDown ? { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight } : null;
}

export function clearPendingChatScrollDirection(el: HTMLElement): void {
  if (directions.get(el)?.pendingDown) setChatScrollDirection(el, 0);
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
    setChatScrollDirection(el, 0);
    return 0;
  }
  if (nativeDelta > 0) {
    evidence.pendingDown = null;
    return 1;
  }
  if (nativeDelta < 0) setChatScrollDirection(el, 0);
  return 0;
}
