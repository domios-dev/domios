import { CHAT_TAIL_TOLERANCE_PX, chatTailGap, chatUserScrollChanged, chatViewportLayoutChanged } from "./chatScrollDecisions";
import { editFrontendScroll } from "../../lib/frontendUpdate/appState";
import { ChatScrollMemory, type ChatScrollBookmark, type ChatScrollState } from "./chatScrollMemory";
import { apiHost, relayTarget } from "../../lib/webApi";
export type { ChatScrollState } from "./chatScrollMemory";

export interface ChatViewportGeometry {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

export type ChatRevealAlignment = "start" | "center" | "nearest";
export type ChatViewportIntent =
  | { kind: "start" | "tail" }
  | { kind: "restore"; bookmark: ChatScrollBookmark }
  | { kind: "reveal"; element: HTMLElement; alignment: ChatRevealAlignment }
  | { kind: "position"; top: number };

interface ChatScrollCorrection {
  delta: number;
  expected: number | null;
  writing: boolean;
}

const scrollCorrections = new WeakMap<HTMLElement, ChatScrollCorrection>();

export function writeChatScrollPosition(el: HTMLElement, top: number, placement?: {
  before: number;
  nativeBefore: number;
  request?: number;
}): number {
  const before = placement?.before ?? el.scrollTop;
  const nativeBefore = placement?.nativeBefore ?? before;
  if (top === before && before === nativeBefore) return before;
  const previous = scrollCorrections.get(el)?.delta ?? 0;
  const sample: ChatScrollCorrection = {
    delta: previous + top - nativeBefore, expected: top, writing: true,
  };
  scrollCorrections.set(el, sample);
  try {
    if (top !== before) el.scrollTop = placement?.request ?? top;
  } finally {
    sample.writing = false;
  }
  const actual = top === before ? before : el.scrollTop;
  sample.delta = previous + actual - nativeBefore;
  sample.expected = actual;
  return actual;
}

export function isProgrammaticScrollWrite(el: HTMLElement, top = el.scrollTop): boolean {
  const sample = scrollCorrections.get(el);
  if (!sample) return false;
  if (sample.writing) return true;
  if (sample.expected === top) return true;
  sample.expected = null;
  return false;
}

export function chatNativeScrollTop(el: HTMLElement, top = el.scrollTop): number {
  isProgrammaticScrollWrite(el, top);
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
): ChatViewportMode {
  const layoutChanged = chatViewportLayoutChanged(previous, viewport);
  if (layoutChanged && (!userScrolling || !chatUserScrollChanged(previous, viewport))) return currentMode;
  if (currentMode === "pinned" && isChatViewportAtBottom(viewport)) return "pinned";
  if (viewport.scrollTop < previous.scrollTop) return "detached";
  if (allowPin && isChatViewportAtBottom(viewport)) return "pinned";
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
