// Run: npx tsx src/components/Terminal/useChatSession.unavailable.test.tsx

import { act } from "react";
import { Window } from "happy-dom";
import { createRoot } from "react-dom/client";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { chatBodyView } from "./chatBodyVisibility";
import type { ChatUnavailableReason } from "./chatSessionAuthority";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  hostChange,
  hostChatEvent,
  hostPage,
  hostRow,
  hostStartPage,
  hostStartUnavailable,
} from "./hostTranscript.testSupport";
import { useChatSession } from "./useChatSession";

const window = new Window({ url: "http://localhost/" });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true });
Object.defineProperty(globalThis, "window", { value: window, configurable: true });
Object.defineProperty(globalThis, "document", { value: window.document, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", { value: window.HTMLElement, configurable: true });
Object.defineProperty(globalThis, "Event", { value: window.Event, configurable: true });
Object.defineProperty(globalThis, "CustomEvent", { value: window.CustomEvent, configurable: true });

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

interface Observed {
  loading: boolean;
  recovering: boolean;
  error: string | null;
  transcriptUnavailable: ChatUnavailableReason | null;
  messages: string[];
}

function bodyKind(observed: Observed, hasTranscript: boolean): string {
  return chatBodyView({
    hasTranscript,
    chatLoading: observed.loading || observed.recovering || observed.error != null,
    unavailable: observed.transcriptUnavailable,
    bootView: { kind: "none" },
  }).kind;
}

async function main() {
  // A terminal state that arrived on a schedule would be a deadline wearing a
  // readiness costume; nothing in this hook may leave one scheduled.
  const activeWaits = new Set<unknown>();
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  Object.defineProperty(globalThis, "setTimeout", {
    value: ((callback: () => void, delay?: number) => {
      const id = nativeSetTimeout(callback, delay);
      if ((delay ?? 0) >= 1_000) activeWaits.add(id);
      return id;
    }) as typeof setTimeout,
    configurable: true,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    value: ((id?: ReturnType<typeof setTimeout>) => {
      activeWaits.delete(id);
      return nativeClearTimeout(id);
    }) as typeof clearTimeout,
    configurable: true,
  });

  const { __setInvokeForTest, __setListenForTest } = await import("../../lib/bridge");
  setEventStreamId("fixture-stream");
  clearHostChatPictures();
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  let starts = 0;

  __setListenForTest(async (event, handler) => {
    const match = /^tab-chat-msg-(.+)$/.exec(event);
    if (match) listeners.set(match[1], handler as (e: { payload: unknown }) => void);
    return () => {
      if (match) listeners.delete(match[1]);
    };
  });

  const lateRow = hostRow("late", 1, "late transcript", { timestamp: "1" });
  __setInvokeForTest((async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === "chat_send_status" || cmd === "chat_send_dismissals") return [];
    if (cmd === "chat_start") {
      starts += 1;
      if (starts === 1) return hostStartUnavailable(args.subscriptionId, "no_source");
      return hostStartPage(args.subscriptionId, hostPage([lateRow], { epoch: "epoch-late", revision: 1 }));
    }
    return {};
  }) as never);

  const observed = new Map<string, Observed>();
  function Harness({ tabId, sessionId }: { tabId: string; sessionId: string }) {
    const session = useChatSession({ tabId, agentSessionId: sessionId, sessionBindingNonce: null });
    observed.set(tabId, {
      loading: session.loading,
      recovering: session.recovering,
      error: session.error,
      transcriptUnavailable: session.transcriptUnavailable,
      messages: session.allMessages.map((message) => message.content),
    });
    return null;
  }
  const readState = (tabId: string): Observed => {
    const state = observed.get(tabId);
    assert(state, `no observed state for ${tabId}`);
    return state;
  };

  // A provider that names no transcript source: the host says so, and the wait
  // that would never end is reported instead of entered.
  const missingTab = "codex-no-source";
  const missingHost = document.createElement("div");
  const missingRoot = createRoot(missingHost);
  try {
    await act(async () => missingRoot.render(<Harness tabId={missingTab} sessionId="bound-session" />));

    let state = readState(missingTab);
    assert(state.transcriptUnavailable === "no_transcript_source", "a sourceless bound session was not reported");
    assert(state.loading === false, "a reported failure left the hook loading");
    assert(bodyKind(state, false) === "failed", "the chat body kept spinning on a reported failure");
    assert(activeWaits.size === 0, "the terminal state was reached on a timer");
    assert(starts === 1, "the reported failure re-attached instead of settling");

    // Only an observed change clears it — never elapsed time, never a re-poll.
    await act(async () => listeners.get(missingTab)?.({
      payload: hostChatEvent(missingTab, hostChange(1, { epoch: "epoch-late", upserts: [lateRow] })),
    }));
    state = readState(missingTab);
    assert(state.transcriptUnavailable === null, "an observed delta did not clear the reported failure");
    assert(state.messages[0] === "late transcript", "the observed delta was not committed");
    assert(bodyKind(state, true) === "none", "the recovered body did not return to content");
    assert(activeWaits.size === 0, `the hook left ${activeWaits.size} timed waits`);

    console.log("PASS the chat loader reaches a reported terminal state, never an unbounded wait");
  } finally {
    await act(async () => missingRoot.unmount());
    clearHostChatPictures();
    setEventStreamId(null);
    __setInvokeForTest(null);
    __setListenForTest(null);
    Object.defineProperty(globalThis, "setTimeout", { value: nativeSetTimeout, configurable: true });
    Object.defineProperty(globalThis, "clearTimeout", { value: nativeClearTimeout, configurable: true });
  }
}

void main();
