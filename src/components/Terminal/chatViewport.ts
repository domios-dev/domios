import { CHAT_TAIL_TOLERANCE_PX, chatTailGap, chatUserScrollChanged, chatViewportLayoutChanged } from "./chatScrollDecisions";
import { editFrontendScroll } from "../../lib/frontendUpdate/appState";
import { ChatScrollMemory, type ChatScrollBookmark, type ChatScrollState } from "./chatScrollMemory";
import { apiHost, relayTarget } from "../../lib/webApi";
import { clearPendingChatScrollDirection, type ChatScrollDirection } from "./chatScrollDirection";
export type { ChatScrollState } from "./chatScrollMemory";

export interface ChatViewportGeometry {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

export type ChatRevealAlignment = "start" | "center" | "nearest";
export type ChatViewportIntent =
  | { kind: "start"; seeking?: boolean }
  | { kind: "tail" }
  | { kind: "restore"; bookmark: ChatScrollBookmark }
  | { kind: "reveal"; element: HTMLElement; alignment: ChatRevealAlignment }
  | { kind: "position"; top: number }
  | { kind: "disclosure"; intent: "expand" | "collapse"; shift: number; scrollTopBefore: number };

interface ChatScrollCorrection {
  delta: number;
  expected: number | null;
  writing: boolean;
}

const scrollCorrections = new WeakMap<HTMLElement, ChatScrollCorrection>();
const integerScrollElements = new WeakSet<HTMLElement>();
const mountedScrollSamples = new WeakMap<HTMLElement, {
  reconciled: ChatViewportGeometry;
  eventTop: number;
  clampFrom: number | null;
}>();

export function recordMountedScrollGeometry(el: HTMLElement, reconciled: ChatViewportGeometry | null): void {
  const before = mountedScrollSamples.get(el)?.reconciled;
  if (before && reconciled && chatViewportLayoutChanged(before, reconciled)) clearPendingChatScrollDirection(el);
  if (reconciled) {
    mountedScrollSamples.set(el, { reconciled, eventTop: reconciled.scrollTop, clampFrom: null });
  } else {
    mountedScrollSamples.delete(el);
    scrollCorrections.delete(el);
    integerScrollElements.delete(el);
  }
}

export function writeChatScrollPosition(el: HTMLElement, top: number, placement?: {
  before: number;
  nativeBefore: number;
  request?: number;
}): number {
  const before = placement?.before ?? el.scrollTop;
  clearPendingChatScrollDirection(el);
  const nativeBefore = placement?.nativeBefore ?? before;
  const truncates = placement?.request == null && integerScrollElements.has(el);
  const target = truncates ? Math.round(top) : top;
  if (target === before && before === nativeBefore) return before;
  const previous = scrollCorrections.get(el)?.delta ?? 0;
  const sample: ChatScrollCorrection = {
    delta: previous + target - nativeBefore, expected: target, writing: true,
  };
  scrollCorrections.set(el, sample);
  let actual = before;
  try {
    if (target !== before) {
      el.scrollTop = placement?.request ?? target;
      actual = el.scrollTop;
      // Only a scrollport that truncates fractional scrollTop (error > 0.5px to an integer) needs nearest-pixel rounding.
      if (placement?.request == null && !truncates && !Number.isInteger(top) && Number.isInteger(actual)) {
        const maximum = Math.max(0, el.scrollHeight - el.clientHeight);
        if (top > 0 && top < maximum - 1 && Math.abs(actual - top) > 0.5) {
          integerScrollElements.add(el);
          const rounded = Math.round(top);
          if (rounded !== actual && Math.abs(rounded - top) < Math.abs(actual - top)) {
            el.scrollTop = rounded;
            actual = el.scrollTop;
          }
        }
      }
    }
  } finally {
    sample.writing = false;
  }
  sample.delta = previous + actual - nativeBefore;
  sample.expected = actual;
  return actual;
}

export function isWritingChatScrollPosition(el: HTMLElement): boolean {
  return scrollCorrections.get(el)?.writing === true;
}

export function isProgrammaticScrollWrite(el: HTMLElement, top = el.scrollTop): boolean {
  const sample = scrollCorrections.get(el);
  if (sample?.writing || sample?.expected === top) return true;
  if (sample) sample.expected = null;
  const mounted = mountedScrollSamples.get(el);
  if (!mounted) return false;
  const priorTop = mounted.eventTop;
  mounted.eventTop = top;
  mounted.clampFrom = null;
  if (top >= priorTop) return false;
  const maximum = Math.max(0, el.scrollHeight - el.clientHeight);
  const oldMaximum = Math.max(0, mounted.reconciled.scrollHeight - mounted.reconciled.clientHeight);
  if (maximum < oldMaximum && priorTop > maximum && Math.abs(top - maximum) <= CHAT_TAIL_TOLERANCE_PX) {
    mounted.clampFrom = priorTop;
    scrollCorrections.set(el, { delta: (sample?.delta ?? 0) + top - priorTop, expected: top, writing: false });
    return true;
  }
  return false;
}

export function chatScrollAnchorTop(el: HTMLElement, top: number): number {
  isProgrammaticScrollWrite(el, top);
  return mountedScrollSamples.get(el)?.clampFrom ?? top;
}

export function chatNativeScrollTop(el: HTMLElement, top = el.scrollTop): number {
  isProgrammaticScrollWrite(el, top);
  return top - (scrollCorrections.get(el)?.delta ?? 0);
}

export function peekChatNativeScrollTop(el: HTMLElement, top = el.scrollTop): number {
  return top - (scrollCorrections.get(el)?.delta ?? 0);
}

export type ChatViewportMode = "pinned" | "detached";

export function isChatViewportAtBottom(viewport: ChatViewportGeometry): boolean {
  return chatTailGap(viewport) < CHAT_TAIL_TOLERANCE_PX;
}

export function snapChatViewportToBottom(viewport: ChatViewportGeometry): void {
  viewport.scrollTop = viewport.scrollHeight;
}

export function nextChatViewportMode(viewport: ChatViewportGeometry): ChatViewportMode {
  return isChatViewportAtBottom(viewport) ? "pinned" : "detached";
}

// Fractional device-pixel scroll offsets can leave the visual bottom short of the exact bottom.
const VIEWPORT_REATTACH_TOLERANCE_PX = 2;

export function isChatViewportNearBottom(viewport: ChatViewportGeometry): boolean {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < VIEWPORT_REATTACH_TOLERANCE_PX;
}

export function chatViewportModeAfterScroll(
  currentMode: ChatViewportMode,
  previous: ChatViewportGeometry,
  viewport: ChatViewportGeometry,
  userScrolling = false,
  allowPin = true,
  nativeDelta?: number,
  direction: ChatScrollDirection = 0,
): ChatViewportMode {
  if (userScrolling && nativeDelta != null) {
    if (direction === -1 && nativeDelta < 0) return "detached";
    if (direction === 1 && nativeDelta > 0) return allowPin && isChatViewportAtBottom(viewport) ? "pinned" : currentMode;
    if (nativeDelta === 0) return currentMode;
  }
  const layoutChanged = chatViewportLayoutChanged(previous, viewport);
  if (layoutChanged && (!userScrolling || !chatUserScrollChanged(previous, viewport))) return currentMode;
  if (userScrolling && nativeDelta != null && direction !== -1 && nativeDelta < 0
    && nativeDelta >= -CHAT_TAIL_TOLERANCE_PX && currentMode === "pinned" && isChatViewportAtBottom(previous)) return "pinned";
  if (currentMode === "pinned" && isChatViewportAtBottom(viewport)) return "pinned";
  const movement = nativeDelta ?? viewport.scrollTop - previous.scrollTop;
  if (movement < (userScrolling ? -0.5 : 0)) return "detached";
  if (allowPin && movement > (userScrolling && direction === 1 ? 0 : 1) && isChatViewportAtBottom(viewport)) return "pinned";
  return currentMode;
}

export interface ChatPrependSnapshot {
  scrollHeight: number;
  scrollTop: number;
}

export function chatScrollTopAfterPrepend(
  before: ChatPrependSnapshot,
  nextScrollHeight: number,
): number {
  return before.scrollTop + Math.max(0, nextScrollHeight - before.scrollHeight);
}

export function shouldRestoreChatViewport(
  active: boolean,
  loading: boolean,
  messageCount: number,
  currentKey: string,
  restoredKey: string,
): boolean {
  return active && !loading && messageCount > 0 && currentKey !== restoredKey;
}

let persistedChatScrollStates = new ChatScrollMemory();
let persistedScope: string | null = null;

function chatScrollMemory(): ChatScrollMemory {
  try {
    const key = `codeterm:chat-scroll:${apiHost()}:${relayTarget()?.id ?? "self"}`;
    if (persistedScope !== key) {
      persistedChatScrollStates = new ChatScrollMemory(32, { storage: sessionStorage, key });
      persistedScope = key;
    }
  } catch {}
  return persistedChatScrollStates;
}

export function getPersistedChatScrollState(key: string): ChatScrollState | null {
  return chatScrollMemory().read(key);
}

export function setPersistedChatScrollState(key: string, state: ChatScrollState): void {
  editFrontendScroll(key, "chat", JSON.stringify(state));
  chatScrollMemory().save(key, state);
}

export function clearPersistedChatScrollState(key: string): void {
  chatScrollMemory().clear(key);
}
