// Run: npx tsx src/components/Terminal/useChatSession.recovery.test.tsx

import { act } from "react";
import { Window } from "happy-dom";
import { createRoot } from "react-dom/client";
import type { ChatAttachmentState } from "./chatSessionAuthority";
import { setEventStreamId } from "../../lib/eventStreamReady";
import { clearHostChatPictures } from "./hostChatPictures";
import {
  hostChange,
  hostChatEvent,
  hostPage,
  hostRow,
  hostStartPage,
  hostStartPending,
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

async function main() {
  // Attach readiness is proven by an observed event or attach edge, never by a
  // deadline, so any lingering scheduled wait is itself the contract violation.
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
  let starts = 0;
  let stops = 0;
  let currentEpoch = "unbound:tab:null";
  let revision = 0;
  let nextSeq = 1;
  let listener: ((event: { payload: unknown }) => void) | null = null;
  __setListenForTest(async (event, handler) => {
    if (event === "tab-chat-msg-tab") {
      listener = handler as typeof listener;
      return () => { if (listener === handler) listener = null; };
    }
    return () => {};
  });
  __setInvokeForTest((async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === "chat_send_status" || cmd === "chat_send_dismissals") return [];
    if (cmd === "chat_start") {
      starts += 1;
      return hostStartPending(args.subscriptionId, currentEpoch, revision);
    }
    if (cmd === "chat_stop") stops += 1;
    return {};
  }) as never);

  let latest: {
    attachmentState: ChatAttachmentState;
    error: string | null;
    recovering: boolean;
    messages: string[];
    retry: () => void;
  } = {
    attachmentState: "idle",
    error: null as string | null,
    recovering: false,
    messages: [] as string[],
    retry: () => {},
  };
  function Harness({ sessionId }: { sessionId: string | null }) {
    const session = useChatSession({ tabId: "tab", agentSessionId: sessionId, sessionBindingNonce: null });
    latest = {
      attachmentState: session.attachmentState,
      error: session.error,
      recovering: session.recovering,
      messages: session.allMessages.map((message) => message.content),
      retry: session.retry,
    };
    return null;
  }
  const attachmentState = (): ChatAttachmentState => latest.attachmentState;

  const deliver = async (id: string, content: string) => {
    revision += 1;
    const row = hostRow(id, nextSeq++, content, { timestamp: id });
    await act(async () => listener?.({
      payload: hostChatEvent("tab", hostChange(revision, { epoch: currentEpoch, upserts: [row] })),
    }));
  };

  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness sessionId={null} />));
    assert(starts === 1, "fresh snapshot started more than once");
    assert(attachmentState() === "awaiting_session", "fresh chat did not await its first session");
    assert(!latest.recovering, "fresh chat was misclassified as recovering history");
    assert(latest.error == null, "fresh chat surfaced a history error");
    assert(activeWaits.size === 0, "awaiting a first session scheduled a wait");

    currentEpoch = "epoch-bound";
    revision = 0;
    await act(async () => root.render(<Harness sessionId="bound-session" />));
    assert(Number(starts) === 2, "bound snapshot did not start exactly once");
    assert(attachmentState() === "awaiting_store", "bound pending snapshot did not await its store");
    assert(latest.recovering, "a bound chat awaiting its store is recovering history");
    assert(activeWaits.size === 0, "a pending attach scheduled a wait");

    await deliver("history", "history restored");
    assert(!latest.recovering, "chat stayed in recovering state");
    assert(attachmentState() === "attached", "an observed event did not complete the attach");
    assert(latest.messages[0] === "history restored", "history was not restored");
    assert(latest.error == null, "a completed attach surfaced an error");

    const stopsBeforeRetry = stops;
    await act(async () => latest.retry());
    assert(Number(starts) === 3, "retry did not request a fresh snapshot");
    assert(stops === stopsBeforeRetry + 1, "retry did not stop exactly the prior subscription");
    assert(attachmentState() === "awaiting_store", "retry did not re-enter the awaiting state");
    assert(latest.recovering, "a re-attaching bound chat is recovering history");
    assert(activeWaits.size === 0, "a re-attach scheduled a failure deadline");

    // The only thing that resolves the pending re-attach is the next observed
    // event; nothing here can be advanced by elapsed time.
    await deliver("tail", "tail restored");
    assert(attachmentState() === "attached", "the observed event did not resolve the re-attach");
    assert(!latest.recovering, "the re-attached chat stayed recovering");
    assert(latest.error == null, "the re-attached chat surfaced an error");
    assert(
      latest.messages.join(",") === "history restored,tail restored",
      `same-authority recovery lost loaded history (${latest.messages})`,
    );

    const stopsBeforeUnmount = stops;
    await act(async () => root.unmount());
    assert(stops === stopsBeforeUnmount + 1, "unmount did not release the live subscription");
    assert(activeWaits.size === 0, `attach left ${activeWaits.size} timed waits`);

    await verifyRemoteReconnectRecovery();
    console.log("PASS attach readiness comes from observed events, never from a deadline");
  } finally {
    await act(async () => root.unmount());
    clearHostChatPictures();
    setEventStreamId(null);
    __setInvokeForTest(null);
    __setListenForTest(null);
    Object.defineProperty(globalThis, "setTimeout", { value: nativeSetTimeout, configurable: true });
    Object.defineProperty(globalThis, "clearTimeout", { value: nativeClearTimeout, configurable: true });
  }
}

async function verifyRemoteReconnectRecovery() {
  const { __setInvokeForTest, __setListenForTest } = await import("../../lib/bridge");
  const { peerEventRail } = await import("../../lib/peerEventRail");
  const { readRemoteChatStatus, resetRemoteChatStatus, updateRemoteChatPeers } = await import("../../lib/remoteChatStatus");
  const { bindRemoteTabEventsTransport } = await import("../../lib/remoteTabEvents");
  const { onRemoteTransportState } = await import("../../lib/remoteTabTransportState");
  bindRemoteTabEventsTransport({
    subscribe: (_path: string, _receive: unknown, options?: { signal?: AbortSignal; onReady?: () => void }) => {
      void Promise.resolve().then(() => { if (!options?.signal?.aborted) options?.onReady?.(); });
      return () => {};
    },
  } as never);
  resetRemoteChatStatus();
  updateRemoteChatPeers({
    paired: [{ instance_id: "peer-air", instance_name: "Air", online: true } as never],
    local_instance_name: "Local",
  });
  const tabId = "mesh:peer-air/remote-chat";
  const railListeners: Array<(event: import("../../lib/peerEventRail").PeerEvent) => void> = [];
  const originalObserve = peerEventRail.observe;
  peerEventRail.observe = (_peerId, listener) => {
    railListeners.push(listener);
    return () => {
      const idx = railListeners.indexOf(listener);
      if (idx >= 0) railListeners.splice(idx, 1);
    };
  };
  let startAttempts = 0;
  const attempts = () => startAttempts;
  const chatChannels: string[] = [];
  const stopChannel = onRemoteTransportState(change => {
    if (change.ordinaryTabId === tabId && change.channel === "chat") chatChannels.push(change.availability);
  });
  __setListenForTest(async () => () => {});
  __setInvokeForTest((async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === "chat_start") {
      startAttempts++;
      if (startAttempts === 1) throw new Error("/api/mesh/relay-to → HTTP 503: Mesh networking is disabled");
      return hostStartPage(
        args.subscriptionId,
        hostPage([hostRow("m1", 1, "reconnected", { timestamp: "t1" })], { epoch: "remote-epoch-1" }),
      );
    }
    if (cmd === "chat_send_status" || cmd === "chat_send_dismissals") return [];
    return {};
  }) as never);

  let latestState: ChatAttachmentState = "idle";
  const currentState = (): ChatAttachmentState => latestState;
  function RemoteHarness() {
    const session = useChatSession({ tabId, agentSessionId: "remote-session", sessionBindingNonce: "nonce" });
    latestState = session.attachmentState;
    return null;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<RemoteHarness />));
    assert(attempts() === 1, "initial remote chat_start ran once");
    assert(currentState() === "failed", "initial remote failure entered failed state");
    assert(readRemoteChatStatus(tabId, "peer-air").failure !== undefined, "remote failure recorded");

    await act(async () => {
      for (const listener of [...railListeners]) listener({ type: "reconcile" });
      await Promise.resolve();
      await Promise.resolve();
    });
    assert(attempts() === 2, "peer rail reconcile retried remote chat_start");
    assert(currentState() === "attached", "reconcile re-attached the remote chat");
    assert(readRemoteChatStatus(tabId, "peer-air").failure === undefined, "re-attach cleared remote chat failure");
    assert(chatChannels.includes("available"), "re-attach published chat channel available");
  } finally {
    stopChannel();
    peerEventRail.observe = originalObserve;
    await act(async () => root.unmount());
    resetRemoteChatStatus();
  }

  // Reconcile while attaching: never replace the running attach; coalesce multiple reconciles into one retry ONLY if it fails.
  const raceTabId = "mesh:peer-air/remote-race";
  const raceRailListeners: Array<(event: import("../../lib/peerEventRail").PeerEvent) => void> = [];
  peerEventRail.observe = (_peerId, listener) => {
    raceRailListeners.push(listener);
    return () => {
      const idx = raceRailListeners.indexOf(listener);
      if (idx >= 0) raceRailListeners.splice(idx, 1);
    };
  };
  let raceAttempts = 0;
  const raceAttemptCount = () => raceAttempts;
  let rejectSlowStart!: (error: Error) => void;
  __setInvokeForTest((async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === "chat_start") {
      raceAttempts++;
      if (raceAttempts === 1) {
        return await new Promise((_resolve, reject) => { rejectSlowStart = reject; });
      }
      return hostStartPage(
        args.subscriptionId,
        hostPage([hostRow("m2", 1, "recovered", { timestamp: "t2" })], { epoch: "remote-epoch-race" }),
      );
    }
    if (cmd === "chat_send_status" || cmd === "chat_send_dismissals") return [];
    return {};
  }) as never);
  let raceState: ChatAttachmentState = "idle";
  const currentRaceState = (): ChatAttachmentState => raceState;
  function RaceHarness() {
    const session = useChatSession({ tabId: raceTabId, agentSessionId: "remote-session-race", sessionBindingNonce: "nonce-race" });
    raceState = session.attachmentState;
    return null;
  }
  const raceHost = document.createElement("div");
  const raceRoot = createRoot(raceHost);
  try {
    updateRemoteChatPeers({
      paired: [{ instance_id: "peer-air", instance_name: "Air", online: true } as never],
      local_instance_name: "Local",
    });
    await act(async () => raceRoot.render(<RaceHarness />));
    assert(raceAttemptCount() === 1, "initial slow remote chat_start started");
    assert(currentRaceState() === "attaching", "remote chat is still attaching when reconcile fires");

    await act(async () => {
      for (let i = 0; i < 3; i += 1) {
        for (const listener of [...raceRailListeners]) listener({ type: "reconcile" });
      }
      await Promise.resolve();
      await Promise.resolve();
    });
    assert(raceAttemptCount() === 1, "reconciles during an active attach do not replace it");
    assert(currentRaceState() === "attaching", "original attach stays running");

    await act(async () => {
      rejectSlowStart(new Error("/api/mesh/relay-to → HTTP 502: mesh_transport_nothing_sent: refused"));
      await Promise.resolve();
      await Promise.resolve();
    });
    assert(raceAttemptCount() === 2, "failed attach runs exactly one coalesced reconcile retry");
    assert(currentRaceState() === "attached", "coalesced retry attaches cleanly");
    assert(readRemoteChatStatus(raceTabId, "peer-air").failure === undefined, "coalesced retry leaves no Couldn't open this chat failure");
  } finally {
    peerEventRail.observe = originalObserve;
    await act(async () => raceRoot.unmount());
    resetRemoteChatStatus();
  }

  // If the running attach succeeds after a reconcile arrived, no second attach is started.
  const okTabId = "mesh:peer-air/remote-ok";
  const okRailListeners: Array<(event: import("../../lib/peerEventRail").PeerEvent) => void> = [];
  peerEventRail.observe = (_peerId, listener) => {
    okRailListeners.push(listener);
    return () => {
      const idx = okRailListeners.indexOf(listener);
      if (idx >= 0) okRailListeners.splice(idx, 1);
    };
  };
  let okAttempts = 0;
  const okAttemptCount = () => okAttempts;
  let resolveSlowStart!: (value: unknown) => void;
  let okSubscriptionId: unknown;
  __setInvokeForTest((async (cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === "chat_start") {
      okAttempts++;
      okSubscriptionId = args.subscriptionId;
      return await new Promise(resolve => { resolveSlowStart = resolve; });
    }
    if (cmd === "chat_send_status" || cmd === "chat_send_dismissals") return [];
    return {};
  }) as never);
  let okState: ChatAttachmentState = "idle";
  const currentOkState = (): ChatAttachmentState => okState;
  function OkHarness() {
    const session = useChatSession({ tabId: okTabId, agentSessionId: "remote-session-ok", sessionBindingNonce: "nonce-ok" });
    okState = session.attachmentState;
    return null;
  }
  const okHost = document.createElement("div");
  const okRoot = createRoot(okHost);
  try {
    updateRemoteChatPeers({
      paired: [{ instance_id: "peer-air", instance_name: "Air", online: true } as never],
      local_instance_name: "Local",
    });
    await act(async () => okRoot.render(<OkHarness />));
    assert(okAttemptCount() === 1 && currentOkState() === "attaching", "running attach in flight");
    await act(async () => {
      for (const listener of [...okRailListeners]) listener({ type: "reconcile" });
      await Promise.resolve();
    });
    assert(okAttemptCount() === 1, "reconcile waits for the running attach");
    await act(async () => {
      resolveSlowStart(hostStartPage(
        okSubscriptionId,
        hostPage([hostRow("m3", 1, "ok", { timestamp: "t3" })], { epoch: "remote-epoch-ok" }),
      ));
      await Promise.resolve();
      await Promise.resolve();
    });
    assert(okAttemptCount() === 1, "succeeding attach discards pending reconcile without a second attach");
    assert(currentOkState() === "attached", "running attach finishes attached");
  } finally {
    peerEventRail.observe = originalObserve;
    await act(async () => okRoot.unmount());
    resetRemoteChatStatus();
  }
}

void main();
