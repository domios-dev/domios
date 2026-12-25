import "./ChatComposer.composition.harness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { __setInvokeForTest } from "../../lib/bridge";
import { resetRemoteChatStatus } from "../../lib/remoteChatStatus";
import { AUTO_RESEND_WINDOW_MS, MAX_AUTO_RESEND_ATTEMPTS } from "./chatAutoResendModel";
import { canAutoResend, deliveryPresentation, deliveryState, isWaitingForRemotePeer } from "./chatDeliveryModel";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { deleteTrackedChatMessage, parkRemoteWaitingSend, type ChatSendStatus } from "./chatSendStatus";
import {
  __setChatSendClockForTest,
  __setChatSendRepositoryForTest,
  addChatSend,
  ensureChatSendTabHydrated,
  failChatSendRequest,
  forgetChatSendsInMemory,
  observeDeliveryStatus,
  readChatSends,
  recordRemoteChatSendFailure,
  useChatSendSnapshot,
} from "./chatSendStore";
import { useChatSendRetry, type AutoResendScheduler } from "./useChatSendRetry";

const T0 = 1_800_000_000_000;
const recipient = { provider_id: "claude", session_id: "sess-1", binding_nonce: "nonce-1" };

function createManualScheduler() {
  const scheduled: Array<{ delayMs: number; cancelled: boolean; run: () => void }> = [];
  const schedule: AutoResendScheduler = (action, delayMs) => {
    const entry = { delayMs, cancelled: false, run: action };
    scheduled.push(entry);
    return () => { entry.cancelled = true; };
  };
  const pending = () => scheduled.filter((entry) => !entry.cancelled);
  const flushNext = () => {
    const next = pending()[0];
    if (!next) return false;
    next.cancelled = true;
    next.run();
    return true;
  };
  return { schedule, scheduled, pending, flushNext };
}

interface HarnessOptions {
  enabled?: boolean;
  remoteFlushReady?: boolean;
  currentRecipient?: typeof recipient;
  lastStopAt?: number;
  now?: () => number;
}

function makeHarness(
  tabId: string,
  scheduler: ReturnType<typeof createManualScheduler>,
  initial: HarnessOptions = {},
) {
  const statesSeen: string[] = [];
  let manualRetry: ((id: string) => Promise<void>) | null = null;
  let current: HarnessOptions = { enabled: true, currentRecipient: recipient, now: () => T0 + 100, ...initial };
  function Probe(props: HarnessOptions) {
    const { sends, hydration } = useChatSendSnapshot(tabId);
    const send = sends[0];
    const nowFn = props.now ?? (() => T0 + 100);
    if (send) {
      const nowMs = nowFn();
      statesSeen.push(deliveryPresentation(send, false, nowMs, Boolean(props.enabled) && canAutoResend(send, {
        currentRecipient: props.currentRecipient, nowMs, sends, lastStopAt: props.lastStopAt,
      })));
    }
    manualRetry = useChatSendRetry({
      tabId,
      sends,
      hydration,
      autoResendEnabled: Boolean(props.enabled),
      remoteFlushReady: Boolean(props.remoteFlushReady),
      currentRecipient: props.currentRecipient,
      lastStopAt: props.lastStopAt,
      recoveryBlocksSend: () => false,
      captureEchoBoundary: () => undefined,
      expandDeliveryTasks: (text) => ({ kind: "expanded", text }),
      observeChatSendStatus: observeDeliveryStatus,
      schedule: scheduler.schedule,
      now: nowFn,
    });
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (patch?: Partial<HarnessOptions>) => {
    current = { ...current, ...patch };
    return act(async () => { root.render(createElement(Probe, current)); });
  };
  return {
    statesSeen,
    manualRetry: () => manualRetry!,
    mount: () => render(),
    update: (patch: Partial<HarnessOptions>) => render(patch),
    unmount: () => act(async () => { root.unmount(); host.remove(); }),
  };
}

test("proven non-delivery retries quietly without flicker and succeeds on the same bubble", async () => {
  const tabId = "auto-resend-succeeds";
  const repo = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repo);
  __setChatSendClockForTest(() => T0 + 100);
  const scheduler = createManualScheduler();
  const sentCalls: Array<{ clientToken: string; text: string; expectedRecipient?: unknown }> = [];
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
    if (command === "chat_send_text") {
      const token = String(args?.clientToken ?? "");
      sentCalls.push({ clientToken: token, text: String(args?.text ?? ""), expectedRecipient: args?.expectedRecipient });
      const status: ChatSendStatus = {
        tab_id: tabId, send_id: "tx-retry-ok", correlationId: token, state: "delivered",
        error: null, ledger_id: "ledger", sequence: 2, retained_from: 1,
      };
      return status as T;
    }
    return [] as T;
  });

  const rotated = { provider_id: "claude", session_id: "sess-1", binding_nonce: "nonce-2" };
  const harness = makeHarness(tabId, scheduler, { currentRecipient: rotated });
  try {
    await harness.mount();
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    await act(async () => {
      addChatSend(tabId, {
        id: "bubble-1", correlationId: "tok-0", content: "hello", sentAtMs: T0,
        target: { expectedRecipient: recipient },
      });
    });
    await act(async () => {
      observeDeliveryStatus({
        tab_id: tabId, send_id: "tx-0", correlationId: "tok-0", state: "failed",
        error: "launch_ended_before_write", ledger_id: "ledger", sequence: 1, retained_from: 1,
      });
    });
    assert.equal(scheduler.pending().length, 1, "one automatic retry is scheduled");
    assert.equal(harness.statesSeen.includes("failed"), false, "no flicker to failed before auto-retry runs");

    await act(async () => { scheduler.flushNext(); });
    assert.equal(sentCalls.length, 1, "automatic resend fires once");
    assert.deepEqual(sentCalls[0].expectedRecipient, rotated, "refreshes rotated nonce on same session");
    assert.equal(readChatSends(tabId).length, 1, "no second bubble");
    assert.equal(readChatSends(tabId)[0]?.id, "bubble-1");
    assert.equal(deliveryState(readChatSends(tabId)[0]!), "delivered");
    assert.equal(harness.statesSeen.includes("failed"), false, "never flashed failed on success");
  } finally {
    await harness.unmount();
    __setInvokeForTest(null);
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
  }
});

class BroadcastMemoryRepository extends MemoryChatSendRepository {
  private readonly externalListeners = new Set<(tabId: string, sendId: string) => void>();

  override subscribe(listener: (tabId: string, sendId: string) => void): () => void {
    const unsub = super.subscribe(listener);
    this.externalListeners.add(listener);
    return () => {
      this.externalListeners.delete(listener);
      unsub();
    };
  }

  emitExternal(tabId: string, sendId: string): void {
    for (const listener of this.externalListeners) listener(tabId, sendId);
  }
}

test("automatic resend fails visibly after bounded tries and never fires unsolicited on reload or in another window", async () => {
  const tabId = "auto-resend-bounds-and-reload";
  const repo = new BroadcastMemoryRepository(() => clock);
  __setChatSendRepositoryForTest(repo);
  let clock = T0 + 100;
  __setChatSendClockForTest(() => clock);
  const scheduler = createManualScheduler();
  let attemptSeq = 1;
  const sentTokens: string[] = [];
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
    if (command === "chat_send_text") {
      const token = String(args?.clientToken ?? "");
      sentTokens.push(token);
      attemptSeq += 1;
      const status: ChatSendStatus = {
        tab_id: tabId, send_id: `tx-${attemptSeq}`, correlationId: token, state: "failed",
        error: "launch_ended_before_write", ledger_id: "ledger", sequence: attemptSeq, retained_from: 1,
      };
      return status as T;
    }
    return [] as T;
  });

  const firstMount = makeHarness(tabId, scheduler, { now: () => clock });
  try {
    await firstMount.mount();
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    await act(async () => {
      addChatSend(tabId, {
        id: "bubble-1", correlationId: "tok-0", content: "hello", sentAtMs: T0,
        target: { expectedRecipient: recipient },
      });
      observeDeliveryStatus({
        tab_id: tabId, send_id: "tx-1", correlationId: "tok-0", state: "failed",
        error: "launch_ended_before_write", ledger_id: "ledger", sequence: 1, retained_from: 1,
      });
    });
    // Exhaust all bounded automatic retries in the originating window.
    for (let i = 0; i < MAX_AUTO_RESEND_ATTEMPTS; i += 1) {
      clock += 500;
      await act(async () => {
        assert.equal(scheduler.flushNext(), true, `attempt ${i + 1} scheduled`);
        for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
      });
    }
    assert.equal(sentTokens.length, MAX_AUTO_RESEND_ATTEMPTS, "strictly bounded");
    assert.equal(readChatSends(tabId)[0]?.autoResendCount, MAX_AUTO_RESEND_ATTEMPTS);
    assert.equal(firstMount.statesSeen[firstMount.statesSeen.length - 1], "failed");
    assert.equal(scheduler.pending().length, 0);
  } finally {
    await firstMount.unmount();
  }

  // M2: Reloading/reopening a failed persisted send with retries still left must NOT auto-resend unsolicited.
  const tabReload = "auto-resend-reloaded";
  await repo.persist(tabReload, undefined, {
    id: "stale-bubble", correlationId: "tok-old", content: "from yesterday", sentAtMs: T0,
    requestFailed: true, requestError: "pty_unavailable", autoResendable: true,
    target: { expectedRecipient: recipient },
  });
  forgetChatSendsInMemory();
  const reloadMount = makeHarness(tabReload, scheduler, { now: () => T0 + 200 });
  try {
    await reloadMount.mount();
    await act(async () => { await ensureChatSendTabHydrated(tabReload); });
    assert.equal(readChatSends(tabReload)[0]?.restored, true);
    assert.equal(scheduler.pending().length, 0, "reloaded failure never auto-resends");
    assert.equal(reloadMount.statesSeen[reloadMount.statesSeen.length - 1], "failed");
  } finally {
    await reloadMount.unmount();
  }

  // M1: Another window receiving a pre-admission refusal via BroadcastChannel must NEVER schedule auto-resend.
  const tabOtherWin = "auto-resend-other-window";
  forgetChatSendsInMemory();
  const otherWinMount = makeHarness(tabOtherWin, scheduler, { now: () => T0 + 200 });
  try {
    await otherWinMount.mount();
    await act(async () => { await ensureChatSendTabHydrated(tabOtherWin); });
    await act(async () => {
      await repo.persist(tabOtherWin, undefined, {
        id: "foreign-bubble", correlationId: "tok-a", content: "sent from window A", sentAtMs: T0,
        requestFailed: true, requestError: "pty_unavailable", autoResendable: true,
        target: { expectedRecipient: recipient },
      });
      repo.emitExternal(tabOtherWin, "foreign-bubble");
      for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
    });
    assert.equal(readChatSends(tabOtherWin).length, 1);
    assert.equal(scheduler.pending().length, 0, "observer window never auto-resends another window's pre-admission refusal");
  } finally {
    await otherWinMount.unmount();
    __setInvokeForTest(null);
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
  }
});

test("stop, newer send, and stale recovery cancel pending auto-resend and surface failed immediately", async () => {
  const tabId = "auto-resend-cancel-guards";
  const repo = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repo);
  let clock = T0 + 100;
  __setChatSendClockForTest(() => clock);
  const scheduler = createManualScheduler();
  let calls = 0;
  __setInvokeForTest(async <T,>(command: string) => {
    if (command === "chat_send_text") calls += 1;
    return [] as T;
  });

  // 1. User clicks Stop while M1 is in backoff -> timer cancelled, bubble flips to failed.
  const harness = makeHarness(tabId, scheduler, { now: () => clock, lastStopAt: 0 });
  try {
    await harness.mount();
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    await act(async () => {
      addChatSend(tabId, { id: "m1", correlationId: "tok-1", content: "first", sentAtMs: T0, target: { expectedRecipient: recipient } });
      failChatSendRequest(tabId, "m1", "pty_unavailable", { autoResendable: true });
    });
    assert.equal(scheduler.pending().length, 1);
    assert.equal(harness.statesSeen[harness.statesSeen.length - 1], "sending");

    await harness.update({ lastStopAt: T0 + 150 });
    assert.equal(scheduler.pending().length, 0, "Stop cancels pending auto-resend timer");
    assert.equal(harness.statesSeen[harness.statesSeen.length - 1], "failed", "Stop immediately flips bubble to failed");

    // 2. Newer send M2 supersedes M1 -> timer cancelled, M1 flips to failed.
    await harness.update({ lastStopAt: 0 });
    assert.equal(scheduler.pending().length, 1);
    await act(async () => {
      addChatSend(tabId, { id: "m2", correlationId: "tok-2", content: "second", sentAtMs: T0 + 200, target: { expectedRecipient: recipient } });
    });
    assert.equal(scheduler.pending().length, 0, "newer send cancels M1 auto-resend");
    assert.equal(harness.statesSeen[harness.statesSeen.length - 1], "failed", "superseded M1 flips to failed");

    // 3. Delayed recovery past freshness window never auto-resends.
    const tabStale = "auto-resend-stale";
    const staleHarness = makeHarness(tabStale, scheduler, { enabled: false, now: () => clock });
    try {
      await staleHarness.mount();
      await act(async () => { await ensureChatSendTabHydrated(tabStale); });
      await act(async () => {
        addChatSend(tabStale, { id: "old", correlationId: "tok-old", content: "old", sentAtMs: T0, target: { expectedRecipient: recipient } });
        failChatSendRequest(tabStale, "old", "launch_ended_before_write", { autoResendable: true });
      });
      clock = T0 + AUTO_RESEND_WINDOW_MS + 60_000;
      await staleHarness.update({ enabled: true, now: () => clock });
      assert.equal(scheduler.pending().length, 0, "stale failure does not auto-resend after late recovery");
      assert.equal(staleHarness.statesSeen[staleHarness.statesSeen.length - 1], "failed");
    } finally {
      await staleHarness.unmount();
    }

    assert.equal(calls, 0, "none of the cancelled or stale sends called chat_send_text");
  } finally {
    await harness.unmount();
    __setInvokeForTest(null);
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
  }
});

test("uncertain sends and withdrawn_unread never trigger automatic resend", async () => {
  const tabId = "auto-resend-never-uncertain";
  const repo = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repo);
  __setChatSendClockForTest(() => T0 + 100);
  const scheduler = createManualScheduler();
  let calls = 0;
  __setInvokeForTest(async <T,>(command: string) => {
    if (command === "chat_send_text") calls += 1;
    return [] as T;
  });

  const harness = makeHarness(tabId, scheduler);
  try {
    await harness.mount();
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    await act(async () => {
      addChatSend(tabId, { id: "unc", correlationId: "tok-unc", content: "maybe written", sentAtMs: T0 });
      observeDeliveryStatus({
        tab_id: tabId, send_id: "tx-unc", correlationId: "tok-unc", state: "submit_unconfirmed",
        error: null, ledger_id: "ledger", sequence: 1, retained_from: 1,
      });
      addChatSend(tabId, { id: "stopped", correlationId: "tok-stop", content: "stopped", sentAtMs: T0 + 1 });
      observeDeliveryStatus({
        tab_id: tabId, send_id: "tx-stop", correlationId: "tok-stop", state: "failed",
        error: "withdrawn_unread", ledger_id: "ledger", sequence: 2, retained_from: 1,
      });
    });
    assert.equal(scheduler.pending().length, 0, "no automatic resend scheduled for uncertain or stopped sends");
    assert.equal(calls, 0, "uncertain send is never written twice");
  } finally {
    await harness.unmount();
    __setInvokeForTest(null);
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
  }
});

test("remote sends parked while reconnecting or offline flush once in order on recovery, survive reload, allow removal, and never repeat uncertain sends", async () => {
  resetRemoteChatStatus();
  const tabId = "mesh:blackstar/tab-1";
  const repo = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repo);
  __setChatSendClockForTest(() => T0 + 100);
  const scheduler = createManualScheduler();
  const sent: Array<{ token: string; text: string }> = [];
  let seq = 0;
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
    if (command === "chat_send_text") {
      const token = String(args?.clientToken ?? "");
      const text = String(args?.text ?? "");
      sent.push({ token, text });
      seq += 1;
      const status: ChatSendStatus = {
        tab_id: "tab-1", send_id: `tx-${seq}`, correlationId: token, state: "written",
        error: null, ledger_id: "ledger", sequence: seq, retained_from: 1,
      };
      return status as T;
    }
    return [] as T;
  });

  const first = makeHarness(tabId, scheduler, { enabled: true, remoteFlushReady: false });
  try {
    await first.mount();
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    await act(async () => {
      addChatSend(tabId, { id: "m1", correlationId: "tok-1", content: "first", sentAtMs: T0, target: { expectedRecipient: recipient } });
      parkRemoteWaitingSend(tabId, "tok-1", "reconnecting");
      addChatSend(tabId, { id: "m2", correlationId: "tok-2", content: "removed before send", sentAtMs: T0 + 1, target: { expectedRecipient: recipient } });
      parkRemoteWaitingSend(tabId, "tok-2", "offline");
      addChatSend(tabId, { id: "m3", correlationId: "tok-3", content: "third", sentAtMs: T0 + 2, target: { expectedRecipient: recipient } });
      parkRemoteWaitingSend(tabId, "tok-3", "reconnecting");
      addChatSend(tabId, { id: "m-unc", correlationId: "tok-unc", content: "maybe reached", sentAtMs: T0 + 3, target: { expectedRecipient: recipient } });
      recordRemoteChatSendFailure(tabId, "tok-unc", { state: "generic", raw: "dropped mid-flight", at: T0 + 3, neverWritten: false });
    });

    const beforeRemove = readChatSends(tabId);
    assert.equal(deliveryState(beforeRemove.find(s => s.id === "m1")!), "queued");
    assert.equal(isWaitingForRemotePeer(beforeRemove.find(s => s.id === "m1")!), true);
    assert.equal(deliveryState(beforeRemove.find(s => s.id === "m-unc")!), "uncertain");
    assert.equal(isWaitingForRemotePeer(beforeRemove.find(s => s.id === "m-unc")!), false);
    assert.equal(sent.length, 0, "nothing sent while reconnecting or offline");

    // Delete m2 before recovery.
    await act(async () => { await deleteTrackedChatMessage(tabId, "m2"); });
    assert.equal(readChatSends(tabId).find(s => s.id === "m2")?.dismissed, true);
  } finally {
    await first.unmount();
  }

  // Simulate full reload: waiting sends survive in IndexedDB and still flush once on recovery.
  forgetChatSendsInMemory();
  const reloaded = makeHarness(tabId, scheduler, { enabled: true, remoteFlushReady: false });
  try {
    await reloaded.mount();
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    const afterReload = readChatSends(tabId);
    assert.equal(isWaitingForRemotePeer(afterReload.find(s => s.id === "m1")!), true, "m1 survives reload");
    assert.equal(afterReload.find(s => s.id === "m2"), undefined, "deleted m2 stays gone after reload");
    assert.equal(isWaitingForRemotePeer(afterReload.find(s => s.id === "m3")!), true, "m3 survives reload");
    assert.equal(deliveryState(afterReload.find(s => s.id === "m-unc")!), "uncertain", "uncertain stays uncertain after reload");
    assert.equal(sent.length, 0, "still held until connection recovers");

    // Connection recovers: m1 and m3 flush automatically in exact order, once each; uncertain never repeats.
    await reloaded.update({ remoteFlushReady: true });
    await act(async () => {
      for (let tick = 0; tick < 12; tick += 1) await Promise.resolve();
    });
    assert.deepEqual(sent, [
      { token: "tok-1", text: "first" },
      { token: "tok-3", text: "third" },
    ], "waiting sends flush once each in exact order");
    assert.equal(deliveryState(readChatSends(tabId).find(s => s.id === "m-unc")!), "uncertain", "uncertain send untouched");

    // Repeated reconnect cycles must never re-send already flushed messages.
    await reloaded.update({ remoteFlushReady: false });
    await reloaded.update({ remoteFlushReady: true });
    await act(async () => {
      for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
    });
    assert.equal(sent.length, 2, "never sends twice");
    assert.equal(scheduler.pending().length, 0, "remote flush uses no timers");
  } finally {
    await reloaded.unmount();
    resetRemoteChatStatus();
    __setInvokeForTest(null);
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
  }
});
