import "./ChatComposer.composition.harness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { __setInvokeForTest } from "../../lib/bridge";
import { MAX_AUTO_RESEND_ATTEMPTS } from "./chatAutoResendModel";
import { canAutoResend, deliveryPresentation, deliveryState } from "./chatDeliveryModel";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import type { ChatSendStatus } from "./chatSendStatus";
import {
  __setChatSendRepositoryForTest,
  addChatSend,
  ensureChatSendTabHydrated,
  forgetChatSendsInMemory,
  observeDeliveryStatus,
  readChatSends,
  useChatSendSnapshot,
} from "./chatSendStore";
import { useChatSendRetry, type AutoResendScheduler } from "./useChatSendRetry";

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

function makeHarness(
  tabId: string,
  scheduler: ReturnType<typeof createManualScheduler>,
  { enabled = true, currentRecipient = recipient } = {},
) {
  const statesSeen: string[] = [];
  let manualRetry: ((id: string) => Promise<void>) | null = null;
  function Probe() {
    const { sends, hydration } = useChatSendSnapshot(tabId);
    const send = sends[0];
    if (send) {
      statesSeen.push(deliveryPresentation(send, false, undefined, enabled && canAutoResend(send, currentRecipient)));
    }
    manualRetry = useChatSendRetry({
      tabId,
      sends,
      hydration,
      autoResendEnabled: enabled,
      currentRecipient,
      recoveryBlocksSend: () => false,
      captureEchoBoundary: () => undefined,
      expandDeliveryTasks: (text) => ({ kind: "expanded", text }),
      observeChatSendStatus: observeDeliveryStatus,
      schedule: scheduler.schedule,
    });
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  return {
    statesSeen,
    manualRetry: () => manualRetry!,
    mount: () => act(async () => { root.render(createElement(Probe)); }),
    unmount: () => act(async () => { root.unmount(); host.remove(); }),
  };
}

test("proven non-delivery retries quietly without flicker and succeeds on the same bubble", async () => {
  const tabId = "auto-resend-succeeds";
  const repo = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repo);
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
        id: "bubble-1", correlationId: "tok-0", content: "hello", sentAtMs: 1_800_000_000_000,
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
    __setChatSendRepositoryForTest(null);
  }
});

test("automatic resend fails visibly only after bounded tries, including a reload in between", async () => {
  const tabId = "auto-resend-exhausted-reload";
  const repo = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repo);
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

  const firstMount = makeHarness(tabId, scheduler);
  try {
    await firstMount.mount();
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    await act(async () => {
      addChatSend(tabId, {
        id: "bubble-1", correlationId: "tok-0", content: "hello", sentAtMs: 1_800_000_000_000,
        target: { expectedRecipient: recipient },
      });
      observeDeliveryStatus({
        tab_id: tabId, send_id: "tx-1", correlationId: "tok-0", state: "failed",
        error: "launch_ended_before_write", ledger_id: "ledger", sequence: 1, retained_from: 1,
      });
    });
    // Run attempt 1 of MAX_AUTO_RESEND_ATTEMPTS (fails too).
    await act(async () => { scheduler.flushNext(); });
    assert.equal(sentTokens.length, 1);
    assert.equal(firstMount.statesSeen.includes("failed"), false, "still quiet sending while retries remain");
  } finally {
    await firstMount.unmount();
  }

  // Simulate full reload in between tries.
  forgetChatSendsInMemory();
  const secondMount = makeHarness(tabId, scheduler);
  try {
    await secondMount.mount();
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    assert.equal(readChatSends(tabId)[0]?.autoResendCount, 1, "durable retry count survives reload");

    // Exhaust remaining bounded automatic retries.
    while (scheduler.pending().length > 0) {
      await act(async () => { scheduler.flushNext(); });
    }
    assert.equal(sentTokens.length, MAX_AUTO_RESEND_ATTEMPTS, "strictly bounded across reload");
    assert.equal(readChatSends(tabId)[0]?.autoResendCount, MAX_AUTO_RESEND_ATTEMPTS);
    assert.equal(secondMount.statesSeen[secondMount.statesSeen.length - 1], "failed", "shows failed once automatic tries are exhausted");
    assert.equal(scheduler.pending().length, 0);
  } finally {
    await secondMount.unmount();
  }

  // Another reload after exhaustion must NEVER trigger another automatic resend.
  forgetChatSendsInMemory();
  const thirdMount = makeHarness(tabId, scheduler);
  try {
    await thirdMount.mount();
    await act(async () => { await ensureChatSendTabHydrated(tabId); });
    assert.equal(scheduler.pending().length, 0, "no further automatic resend after reload");
    assert.equal(sentTokens.length, MAX_AUTO_RESEND_ATTEMPTS);
    assert.equal(thirdMount.statesSeen[thirdMount.statesSeen.length - 1], "failed");
  } finally {
    await thirdMount.unmount();
    __setInvokeForTest(null);
    __setChatSendRepositoryForTest(null);
  }
});

test("uncertain sends and withdrawn_unread never trigger automatic resend", async () => {
  const tabId = "auto-resend-never-uncertain";
  const repo = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repo);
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
      addChatSend(tabId, { id: "unc", correlationId: "tok-unc", content: "maybe written", sentAtMs: 1_800_000_000_000 });
      observeDeliveryStatus({
        tab_id: tabId, send_id: "tx-unc", correlationId: "tok-unc", state: "submit_unconfirmed",
        error: null, ledger_id: "ledger", sequence: 1, retained_from: 1,
      });
      addChatSend(tabId, { id: "stopped", correlationId: "tok-stop", content: "stopped", sentAtMs: 1_800_000_000_001 });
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
    __setChatSendRepositoryForTest(null);
  }
});
