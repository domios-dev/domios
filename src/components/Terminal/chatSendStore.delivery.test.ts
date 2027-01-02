import "./ChatComposer.composition.harness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  addChatSend, beginChatSendRetry, failChatSendRequest, forgetChatSendsInMemory, removeChatSend,
  observeChatSendDismissal, observeDeliveryStatus, readChatSendDismissalMarkers, readChatSends, reconcileChatSendAdmission,
  reconcileDeliveryStatuses, recordChatSendAdmissionFailure, setChatSendDraft, useChatSends,
  __setChatSendClockForTest,
  __setChatSendRepositoryForTest, ensureChatSendTabHydrated, chatSendTabHydrationState, isChatSendTabHydrated,
  retryChatSendTabHydration,
  useChatSendSnapshot, persistLocalChatSendDismissal,
} from "./chatSendStore";
import { deliveryState } from "./chatDeliveryModel";
import type { MessageSegment } from "@codeterm/chat-core";
import type { ChatSendStatus } from "./chatSendStatus";
import { MemoryChatSendDatabase, MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { encodeChatSend, encodeChatSendTombstone, SETTLED_SEND_MAX_AGE_MS } from "./chatSendDurableModel";
import { createChatSendRepository, type ChatSendRepositoryPort } from "./chatSendRepository";

test("forgotten failed system and uncertain outcomes stay dismissed after reload without touching held input", async () => {
  const tabId = "forgotten-outcomes";
  const repository = new MemoryChatSendRepository();
  const now = Date.now();
  const heldStatus: ChatSendStatus = {
    tab_id: tabId, send_id: "send-2", state: "held", error: null,
    ledger_id: "ledger", sequence: 3, retained_from: 1,
    system_send: { content: "body-2", sent_at_ms: now },
  };
  for (const [index, state] of (["failed", "submit_unconfirmed", "held"] as const).entries()) {
    const send = { id: `send-${index}`, content: "", sentAtMs: now,
      status: { tab_id: tabId, send_id: `send-${index}`, state, error: state === "failed" ? "launch_degraded_before_write" : null,
        ledger_id: "ledger", sequence: index + 1, retained_from: 1, system_send: { content: `body-${index}`, sent_at_ms: now } } };
    await repository.persist(tabId, undefined, send);
  }
  __setChatSendRepositoryForTest(repository);
  try {
    await ensureChatSendTabHydrated(tabId);
    reconcileDeliveryStatuses(tabId, [heldStatus]);
    const sends = readChatSends(tabId);
    assert.equal(sends.find(send => send.id === "send-0")?.status?.state, "failed");
    for (const send of sends.filter(send => send.id !== "send-2")) await persistLocalChatSendDismissal(tabId, send);
    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    assert.deepEqual(readChatSends(tabId).filter(send => !send.dismissed).map(send => send.id), ["send-2"]);
  } finally { __setChatSendRepositoryForTest(null); }
});

test("the snapshot counts held sends this window has no record of, once its ledger has loaded", async () => {
  const tabId = "unowned-held";
  const repository = new MemoryChatSendRepository();
  let completeHydration!: () => void;
  repository.hydrationGate = new Promise<void>((resolve) => { completeHydration = resolve; });
  __setChatSendRepositoryForTest(repository);
  const status = (state: ChatSendStatus["state"], sequence: number): ChatSendStatus => ({
    tab_id: tabId, send_id: "elsewhere", correlationId: "elsewhere-token", state, sequence,
    ledger_id: "ledger", retained_from: 1, error: null,
  });
  let seen = -1;
  function Probe() { seen = useChatSendSnapshot(tabId).unownedHeld; return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => reconcileDeliveryStatuses(tabId, [status("held", 1)]));
    assert.equal(seen, 0, "a ledger still loading may hold this send's record");
    await act(async () => { completeHydration(); await ensureChatSendTabHydrated(tabId); });
    assert.equal(seen, 1);
    await act(async () => observeDeliveryStatus(status("failed", 2)));
    assert.equal(seen, 0, "a live settlement ends the count");
    await act(async () => observeDeliveryStatus(status("held", 3)));
    assert.equal(seen, 1);
    await act(async () => reconcileDeliveryStatuses(tabId, []));
    assert.equal(seen, 0, "a server snapshot replaces what was known");
  } finally {
    await act(async () => root.unmount());
    __setChatSendRepositoryForTest(null);
  }
});

test("cold hydration is explicitly pending while local sends remain synchronous", async () => {
  const tabId = "cold-hydration";
  const persisted = encodeChatSend(tabId, { id: "restored", content: "stored", sentAtMs: Date.now() });
  let completeHydration!: (result: Awaited<ReturnType<ChatSendRepositoryPort["hydrateTab"]>>) => void;
  const repository: ChatSendRepositoryPort = {
    hydrateTab: () => new Promise((resolve) => { completeHydration = resolve; }),
    loadDismissals: async () => [],
    persistDismissal: async () => {},
    persist: async () => {},
    remove: async () => {},
    read: async () => undefined,
    readDismissal: async () => undefined,
    subscribe: () => () => {},
    state: () => "pending",
    close: () => {},
  };
  __setChatSendRepositoryForTest(repository);
  try {
    assert.deepEqual(readChatSends(tabId), []);
    assert.equal(chatSendTabHydrationState(tabId), "pending");
    assert.equal(isChatSendTabHydrated(tabId), false);
    addChatSend(tabId, { id: "local", content: "immediate", sentAtMs: 2 });
    assert.deepEqual(readChatSends(tabId).map((send) => send.id), ["local"]);

    completeHydration({ records: [persisted], state: "ready", rowsRead: 1 });
    await ensureChatSendTabHydrated(tabId);

    assert.deepEqual(readChatSends(tabId).map((send) => send.id).sort(), ["local", "restored"]);
    assert.equal(chatSendTabHydrationState(tabId), "ready");
    assert.equal(isChatSendTabHydrated(tabId), true);
  } finally {
    __setChatSendRepositoryForTest(null);
  }
});

test("snapshot hydration state is stable, changes after load, and local edits survive a late read", async () => {
  const tabId = "snapshot-late-hydration";
  const persisted = encodeChatSend(tabId, { id: "shared", content: "stored", sentAtMs: 1 });
  let completeHydration!: (result: Awaited<ReturnType<ChatSendRepositoryPort["hydrateTab"]>>) => void;
  let hydrateCalls = 0;
  const repository: ChatSendRepositoryPort = {
    hydrateTab: () => {
      hydrateCalls += 1;
      return new Promise((resolve) => { completeHydration = resolve; });
    },
    loadDismissals: async () => [],
    persistDismissal: async () => {},
    persist: async () => {},
    remove: async () => {},
    read: async () => undefined,
    readDismissal: async () => undefined,
    subscribe: () => () => {},
    state: () => "pending",
    close: () => {},
  };
  __setChatSendRepositoryForTest(repository);
  const host = document.createElement("div");
  const root = createRoot(host);
  let snapshot!: ReturnType<typeof useChatSendSnapshot>;
  let rerender!: () => void;
  function Probe() {
    const [, setVersion] = useState(0);
    rerender = () => setVersion((version) => version + 1);
    snapshot = useChatSendSnapshot(tabId);
    return null;
  }

  try {
    await act(async () => root.render(createElement(Probe)));
    assert.equal(snapshot.hydration, "pending");
    assert.equal(snapshot.sends.length, 0);
    assert.equal(hydrateCalls, 1);

    await act(async () => {
      addChatSend(tabId, { id: "shared", content: "live edit", sentAtMs: 2 });
      addChatSend(tabId, { id: "new-live", content: "new session send", sentAtMs: 3 });
    });
    assert.deepEqual(snapshot.sends.map((send) => send.id), ["shared", "new-live"]);
    assert.equal(snapshot.sends[0]?.content, "live edit");
    assert.equal(snapshot.hydration, "pending");

    await act(async () => {
      completeHydration({ records: [persisted], state: "ready", rowsRead: 1 });
      await ensureChatSendTabHydrated(tabId);
    });
    assert.equal(snapshot.hydration, "ready");
    assert.deepEqual(snapshot.sends.map((send) => send.id), ["shared", "new-live"]);
    assert.equal(snapshot.sends[0]?.content, "live edit");
    const readySnapshot = snapshot;
    await act(async () => rerender());
    assert.equal(snapshot, readySnapshot);
  } finally {
    await act(async () => root.unmount());
    __setChatSendRepositoryForTest(null);
  }
});

test("a persisted tombstone cannot erase a send created in the current session during hydration", async () => {
  const tabId = "live-over-tombstone";
  let completeHydration!: () => void;
  const repository = new MemoryChatSendRepository();
  repository.hydrationGate = new Promise<void>((resolve) => { completeHydration = resolve; });
  repository.records.set(JSON.stringify([tabId, "live"]), encodeChatSendTombstone(tabId, "live"));
  __setChatSendRepositoryForTest(repository);
  try {
    addChatSend(tabId, { id: "live", correlationId: "live-token", content: "current session", sentAtMs: 1 });
    observeDeliveryStatus({ tab_id: tabId, send_id: "live-tx", correlationId: "live-token", state: "written",
      error: null, ledger_id: "ledger", sequence: 1, retained_from: 1 });
    completeHydration();
    await ensureChatSendTabHydrated(tabId);

    const live = readChatSends(tabId).find((send) => send.id === "live");
    assert.equal(live?.content, "current session");
    assert.equal(live?.status?.state, "written");
  } finally {
    __setChatSendRepositoryForTest(null);
  }
});

test("hydration failure is visible without disabling local sends or inventing delivery failure", async () => {
  const tabId = "snapshot-hydration-failure";
  const repository = new MemoryChatSendRepository();
  repository.failHydration = true;
  __setChatSendRepositoryForTest(repository);
  const host = document.createElement("div");
  const root = createRoot(host);
  let snapshot!: ReturnType<typeof useChatSendSnapshot>;
  function Probe() {
    snapshot = useChatSendSnapshot(tabId);
    return null;
  }

  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => ensureChatSendTabHydrated(tabId));
    assert.equal(snapshot.hydration, "error");
    await act(async () => addChatSend(tabId, { id: "live", correlationId: "live", content: "still usable", sentAtMs: 1 }));
    assert.equal(snapshot.hydration, "error");
    assert.equal(snapshot.sends[0]?.id, "live");
    assert.equal(deliveryState(snapshot.sends[0]!), "sending");
  } finally {
    await act(async () => root.unmount());
    __setChatSendRepositoryForTest(null);
  }
});

test("an evicted tab rehydrates bounded cache metadata and retains unresolved send evidence", async () => {
  const tabId = "lru-written-tab";
  const repository = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repository);
  try {
    addChatSend(tabId, { id: "written", correlationId: "written-token", content: "written", sentAtMs: 1 });
    addChatSend(tabId, { id: "uncertain", correlationId: "uncertain-token", content: "uncertain", sentAtMs: 2 });
    observeDeliveryStatus({ tab_id: tabId, send_id: "written-tx", state: "written", error: null,
      ledger_id: "ledger", sequence: 1, retained_from: 1, correlationId: "written-token" });
    observeDeliveryStatus({ tab_id: tabId, send_id: "uncertain-tx", state: "submit_unconfirmed", error: null,
      ledger_id: "ledger", sequence: 2, retained_from: 1, correlationId: "uncertain-token" });
    await ensureChatSendTabHydrated(tabId);
    assert.deepEqual(readChatSends(tabId).map((send) => send.status?.state), ["written", "submit_unconfirmed"]);

    for (let index = 0; index < 32; index += 1) {
      const otherTab = `lru-other-${index}`;
      readChatSends(otherTab);
      await ensureChatSendTabHydrated(otherTab);
    }

    readChatSends(tabId);
    await ensureChatSendTabHydrated(tabId);
    assert.deepEqual(readChatSends(tabId).map((send) => [send.id, send.status?.state]), [
      ["written", "written"], ["uncertain", "submit_unconfirmed"],
    ]);
    assert.equal(chatSendTabHydrationState(tabId), "ready");
  } finally {
    __setChatSendRepositoryForTest(null);
  }
});

test("explicit hydration retry recovers after a transient storage failure without replacing live edits", async () => {
  const tabId = "explicit-hydration-retry";
  const repository = new MemoryChatSendRepository();
  repository.failHydration = true;
  __setChatSendRepositoryForTest(repository);
  const host = document.createElement("div");
  const root = createRoot(host);
  let snapshot!: ReturnType<typeof useChatSendSnapshot>;
  function Probe() {
    snapshot = useChatSendSnapshot(tabId);
    return createElement("output", null, snapshot.hydration);
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => addChatSend(tabId,
      { id: "live", correlationId: "live-token", content: "live draft", sentAtMs: 1 }));
    await ensureChatSendTabHydrated(tabId);
    assert.equal(snapshot.hydration, "error");
    assert.equal(readChatSends(tabId)[0]?.content, "live draft");

    repository.failHydration = false;
    let finishRead!: () => void;
    repository.hydrationGate = new Promise<void>((resolve) => { finishRead = resolve; });
    let retry!: Promise<void>;
    await act(async () => { retry = retryChatSendTabHydration(tabId); });
    assert.equal(snapshot.hydration, "pending");

    finishRead();
    await act(async () => retry);

    assert.equal(snapshot.hydration, "ready");
    assert.deepEqual(readChatSends(tabId).map((send) => [send.id, send.content]), [["live", "live draft"]]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setChatSendRepositoryForTest(null);
  }
});

test("a peer commit notifies the store, rereads the latest record, and merges delivery evidence", { timeout: 5000 }, async () => {
  const tabId = "peer-ledger-reconcile";
  const database = new MemoryChatSendDatabase();
  const channels: Array<{ listener?: (event: MessageEvent<unknown>) => void }> = [];
  const createChannel = () => {
    const channel: { listener?: (event: MessageEvent<unknown>) => void } = {};
    channels.push(channel);
    return {
      postMessage(value: unknown) {
        for (const peer of channels) if (peer !== channel) peer.listener?.({ data: value } as MessageEvent<unknown>);
      },
      close() { channel.listener = undefined; },
      addEventListener(_type: string, listener: EventListenerOrEventListenerObject) {
        channel.listener = (event) => typeof listener === "function" ? listener(event) : listener.handleEvent(event);
      },
    };
  };
  const receiver = createChatSendRepository({ openDatabase: async () => database, createChannel });
  const peer = createChatSendRepository({ openDatabase: async () => database, createChannel });
  const pending = { id: "bubble", correlationId: "token", content: "payload", sentAtMs: 1 };
  const delivered = { ...pending, status: { send_id: "tx", tab_id: tabId, state: "delivered" as const, error: null,
    ledger_id: "ledger", sequence: 2, retained_from: 1, correlationId: "token" } };
  await peer.persist(tabId, undefined, pending);
  __setChatSendRepositoryForTest(receiver);
  const host = document.createElement("div");
  const root = createRoot(host);
  let sawDelivered!: () => void;
  const deliveredRender = new Promise<void>((resolve) => { sawDelivered = resolve; });
  function Probe() {
    const snapshot = useChatSendSnapshot(tabId);
    if (snapshot.sends.some((send) => send.id === pending.id && send.status?.state === "delivered")) sawDelivered();
    return createElement("output", null, snapshot.sends[0]?.status?.state ?? "pending");
  }

  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => ensureChatSendTabHydrated(tabId));
    assert.equal(host.textContent, "pending");
    await act(async () => {
      await peer.persist(tabId, pending, delivered);
      await deliveredRender;
    });
    assert.equal(host.textContent, "delivered");
    assert.equal(readChatSends(tabId)[0]?.status?.state, "delivered");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    receiver.close();
    peer.close();
    __setChatSendRepositoryForTest(null);
  }
});

test("Retry preserves the row, guards repeated clicks, and accepts only the fresh transaction", () => {
  const tabId = "retry-store";
  addChatSend(tabId, { id: "bubble", correlationId: "original-token", content: "opaque", sentAtMs: 1700000000000 });
  const status: ChatSendStatus = { tab_id: tabId, send_id: "first", state: "failed", ledger_id: "ledger",
    sequence: 4, retained_from: 1, error: null, correlationId: "original-token" };
  observeDeliveryStatus(status);
  const retry = beginChatSendRetry(tabId, "bubble");
  assert(retry);
  assert.notEqual(retry.correlationId, "original-token");
  assert.equal(retry.id, "bubble");
  assert.equal(retry.sentAtMs, 1700000000000);
  assert.equal(beginChatSendRetry(tabId, "bubble"), undefined);
  observeDeliveryStatus({ ...status, sequence: 5 });
  assert.equal(deliveryState(readChatSends(tabId)[0]), "sending");
  observeDeliveryStatus({ ...status, send_id: "second", sequence: 6, state: "delivered", correlationId: retry.correlationId });
  assert.equal(readChatSends(tabId).length, 1);
  assert.equal(deliveryState(readChatSends(tabId)[0]), "delivered");
  assert.equal(beginChatSendRetry(tabId, "bubble"), undefined);
});

async function withStoreProbe(
  tabId: string,
  run: (probe: { repository: MemoryChatSendRepository; writes: Array<{ tabId: string; sendId: string; bytes: number }>;
    renderCount: () => number }) => Promise<void>,
): Promise<void> {
  const repository = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repository);

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let renders = 0;
  function Probe() {
    useChatSends(tabId);
    renders += 1;
    return null;
  }

  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => ensureChatSendTabHydrated(tabId));
    await run({ repository, writes: repository.writes, renderCount: () => renders });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    __setChatSendRepositoryForTest(null);
  }
}

test("replayed dismissal receipts do not republish and compact suppression survives reload", async () => {
  const tabId = "idempotent-dismissal";
  const dismissed = { id: "dismissed", correlationId: "dismiss-token", content: "opaque", sentAtMs: 10 };
  const receipt = { send_id: "receipt-1", send: dismissed };
  await withStoreProbe(tabId, async ({ repository, writes, renderCount }) => {
    await act(async () => addChatSend(tabId, dismissed));

    const beforeDismissal = { writes: writes.length, renders: renderCount() };
    await act(async () => observeChatSendDismissal(tabId, receipt));
    assert.equal(writes.length, beforeDismissal.writes + 1);
    assert.equal(renderCount(), beforeDismissal.renders + 1);

    const afterFirstDismissal = { writes: writes.length, renders: renderCount() };
    for (let index = 0; index < 4; index += 1) {
      await act(async () => observeChatSendDismissal(tabId, receipt));
    }
    assert.equal(writes.length, afterFirstDismissal.writes);
    assert.equal(renderCount(), afterFirstDismissal.renders);

    await act(async () => forgetChatSendsInMemory());
    await act(async () => ensureChatSendTabHydrated(tabId));
    assert.equal(readChatSends(tabId).some((send) => send.id === dismissed.id), false);
    assert.equal(repository.dismissals.has(JSON.stringify([tabId, dismissed.id])), true);
    assert.equal(repository.records.get(JSON.stringify([tabId, dismissed.id]))?.deleted, true);
  });
});

test("unchanged admission evidence does not republish while changed evidence survives reload", async () => {
  const tabId = "idempotent-admission";
  const admission = { id: "admission", correlationId: "admission-token", content: "opaque", sentAtMs: 11 };
  await withStoreProbe(tabId, async ({ writes, renderCount }) => {
    await act(async () => addChatSend(tabId, admission));

    const beforeUnknown = { writes: writes.length, renders: renderCount() };
    await act(async () => reconcileChatSendAdmission(tabId, admission.correlationId, "unknown"));
    assert.equal(writes.length, beforeUnknown.writes + 1);
    assert.equal(renderCount(), beforeUnknown.renders + 1);

    const afterFirstUnknown = { writes: writes.length, renders: renderCount() };
    for (let index = 0; index < 4; index += 1) {
      await act(async () => reconcileChatSendAdmission(tabId, admission.correlationId, "unknown"));
    }
    assert.equal(writes.length, afterFirstUnknown.writes);
    assert.equal(renderCount(), afterFirstUnknown.renders);

    const beforeFailureEvidence = { writes: writes.length, renders: renderCount() };
    await act(async () => recordChatSendAdmissionFailure(tabId, admission.correlationId, false));
    assert.equal(writes.length, beforeFailureEvidence.writes + 1);
    assert.equal(renderCount(), beforeFailureEvidence.renders + 1);

    const afterFailureEvidence = { writes: writes.length, renders: renderCount() };
    for (let index = 0; index < 4; index += 1) {
      await act(async () => recordChatSendAdmissionFailure(tabId, admission.correlationId, false));
    }
    assert.equal(writes.length, afterFailureEvidence.writes);
    assert.equal(renderCount(), afterFailureEvidence.renders);

    const beforeAbsent = { writes: writes.length, renders: renderCount() };
    await act(async () => reconcileChatSendAdmission(tabId, admission.correlationId, "absent"));
    assert.equal(writes.length, beforeAbsent.writes + 1);
    assert.equal(renderCount(), beforeAbsent.renders + 1);

    await act(async () => forgetChatSendsInMemory());
    await act(async () => ensureChatSendTabHydrated(tabId));
    const restored = readChatSends(tabId).find((send) => send.id === admission.id);
    assert.equal(deliveryState(restored!), "failed");
    let retry: ReturnType<typeof beginChatSendRetry>;
    await act(async () => { retry = beginChatSendRetry(tabId, admission.id); });
    assert.equal(retry?.content, admission.content);
    assert.notEqual(retry?.correlationId, admission.correlationId);
  });
});

test("synthetic multi-tab records write only one bounded changed record", async (t) => {
  const rawSends = Object.fromEntries(Array.from({ length: 32 }, (_, tabIndex) => {
    const tabId = `synthetic-tab-${tabIndex}`;
    return [tabId, Array.from({ length: 32 }, (_, sendIndex) => {
      const payload = `synthetic-${tabIndex}-${sendIndex}`.padEnd(512, "x");
      return {
        id: `synthetic-send-${sendIndex}`,
        correlationId: `synthetic-token-${sendIndex}`,
        content: payload,
        sentAtMs: 100 + sendIndex,
        echo: { content: payload, timestampMs: 100 + sendIndex },
        status: { state: "written", system_send: { content: payload, sent_at_ms: 100 + sendIndex } },
        draft: { text: payload, attachments: [], recordedVoiceAttachments: [], capsules: {}, reply: null },
      };
    })];
  }));
  const serializedLedger = JSON.stringify(rawSends);
  const collectionBytes = Buffer.byteLength(serializedLedger, "utf8");
  forgetChatSendsInMemory();

  const tabId = "synthetic-tab-0";
  const receipt = {
    send_id: "synthetic-receipt",
    send: { id: "synthetic-send-0", correlationId: "synthetic-token-0", content: "opaque", sentAtMs: 100 },
  };
  try {
    await withStoreProbe(tabId, async ({ writes, renderCount }) => {
      const before = renderCount();
      await act(async () => observeChatSendDismissal(tabId, receipt));
      assert.equal(writes.length, 1);
      assert.equal(renderCount(), before + 1);
      assert(writes[0].bytes < collectionBytes);

      for (let index = 0; index < 4; index += 1) {
        await act(async () => observeChatSendDismissal(tabId, receipt));
      }
      assert.equal(writes.length, 1);
      assert.equal(renderCount(), before + 1);
      t.diagnostic(`synthetic multi-tab ledger: 32 tabs, 1,024 records; collection UTF-8 bytes=${collectionBytes}; changed record UTF-8 bytes=${writes[0].bytes}; writes=1`);
    });
  } finally {
    forgetChatSendsInMemory();
  }
});

test("voice cancellation removes only its exact optimistic row", () => {
  const tabId = "voice-cancel-store";
  addChatSend(tabId, { id: "voice-row", correlationId: "voice-token", content: "voice", sentAtMs: 10 });
  addChatSend(tabId, { id: "other-row", correlationId: "other-token", content: "other", sentAtMs: 11 });
  removeChatSend(tabId, "voice-token");
  assert.deepEqual(readChatSends(tabId).map((send) => send.id), ["other-row"]);
});

test("unconfirmed writes never offer Retry even after a late request rejection", () => {
  const tabId = "uncertain-store";
  addChatSend(tabId, { id: "bubble", correlationId: "token", content: "opaque", sentAtMs: 1700000000000 });
  observeDeliveryStatus({ tab_id: tabId, send_id: "tx", correlationId: "token", state: "submit_unconfirmed",
    error: null, ledger_id: "ledger", sequence: 3, retained_from: 1 });
  failChatSendRequest(tabId, "token");
  assert.equal(deliveryState(readChatSends(tabId)[0]), "uncertain");
  assert.equal(beginChatSendRetry(tabId, "bubble"), undefined);
});

test("unprepared attachment sends survive restart on their original bubble", async () => {
  const tabId = "restored-preparation";
  await withStoreProbe(tabId, async () => {
    await act(async () => {
      addChatSend(tabId, { id: "bubble", correlationId: "token", content: "opaque", sentAtMs: 1700000000000 });
      setChatSendDraft(tabId, "bubble", { text: "opaque", attachments: ["/opaque/file"], recordedVoiceAttachments: [], capsules: {}, reply: null });
      failChatSendRequest(tabId, "bubble", new Error("image upload rejected"));
      forgetChatSendsInMemory();
    });
    await act(async () => ensureChatSendTabHydrated(tabId));
    assert.equal(readChatSends(tabId).length, 1);
    assert.deepEqual(readChatSends(tabId)[0].draft?.attachments, ["/opaque/file"]);
    assert.equal(readChatSends(tabId)[0].requestError, "image upload rejected");
    assert.equal(deliveryState(readChatSends(tabId)[0]), "failed");
  });
});

test("JSONL matched-row identity survives the persisted delivery ledger", async () => {
  const tabId = "matched-row-restart";
  const matchedRow = {
    source: { source_session_id: "source-session", record: {
      kind: "jsonl" as const, incarnation: "incarnation", record_start: 40, record_row: 2,
    } },
    ordinal: 2,
  };
  await withStoreProbe(tabId, async () => {
    await act(async () => {
      addChatSend(tabId, { id: "bubble", correlationId: "token", content: "opaque", sentAtMs: 1700000000000 });
      observeDeliveryStatus({ tab_id: tabId, send_id: "tx", correlationId: "token", state: "delivered",
        error: null, ledger_id: "ledger", sequence: 1, retained_from: 1, matched_row: matchedRow });
      forgetChatSendsInMemory();
    });
    await act(async () => ensureChatSendTabHydrated(tabId));

    assert.deepEqual(readChatSends(tabId)[0]?.matchedRow, matchedRow);
    assert.equal(deliveryState(readChatSends(tabId)[0]), "delivered");
  });
});

test("retry clears the prior row claim before creating a new send identity", () => {
  const tabId = "matched-row-retry";
  addChatSend(tabId, { id: "bubble", correlationId: "old-token", content: "opaque", sentAtMs: 1700000000000 });
  const matchedRow = { source: { source_session_id: "source", record: {
    kind: "structured" as const, thread_id: "source", item_id: "old-item",
  } }, ordinal: 1 };
  observeDeliveryStatus({ tab_id: tabId, send_id: "old-tx", correlationId: "old-token", state: "failed",
    error: null, ledger_id: "ledger", sequence: 1, retained_from: 1, matched_row: matchedRow });

  const retry = beginChatSendRetry(tabId, "bubble");

  assert(retry);
  assert.equal(retry.matchedRow, undefined);
  assert.notEqual(retry.correlationId, "old-token");
});

test("a lost ledger failure cannot leave a stale Retry after reconnect", () => {
  const tabId = "lost-ledger";
  addChatSend(tabId, { id: "bubble", correlationId: "token", content: "opaque", sentAtMs: 1700000000000 });
  observeDeliveryStatus({ tab_id: tabId, send_id: "tx", correlationId: "token", state: "failed",
    error: null, ledger_id: "old-ledger", sequence: 3, retained_from: 1 });
  reconcileDeliveryStatuses(tabId, []);
  assert.equal(beginChatSendRetry(tabId, "bubble"), undefined);
  assert.equal(readChatSends(tabId).length, 1);
});

test("Retry gives the new attempt its own correlation id on an insecure origin without crypto.randomUUID", () => {
  const tabId = "retry-insecure";
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: { getRandomValues: (b: Uint8Array) => b.fill(7) } });
  try {
    addChatSend(tabId, { id: "bubble", correlationId: "original-token", content: "opaque", sentAtMs: 1700000000000 });
    observeDeliveryStatus({ tab_id: tabId, send_id: "first", state: "failed", ledger_id: "ledger",
      sequence: 1, retained_from: 1, error: null, correlationId: "original-token" });
    const retry = beginChatSendRetry(tabId, "bubble");
    assert(retry);
    assert(retry.correlationId);
    assert.notEqual(retry.correlationId, "original-token");
  } finally {
    if (original) Object.defineProperty(globalThis, "crypto", original);
  }
});

test("restoring a system_send publishes atomically with status and accepts same-sequence segment enrichment", async () => {
  const tabId = "atomic-system-send";
  const repository = new MemoryChatSendRepository();
  __setChatSendRepositoryForTest(repository);
  const wire = '<domios from="tab" label="Dumas" tab="duma0001">opaque routed message</domios>';
  const segments: MessageSegment[] = [{
    type: "frame", kind: "tab", from: "tab",
    attrs: { from: "tab", label: "Dumas", tab: "duma0001" }, body: "opaque routed message", tip: null,
  }];
  const initialStatus: ChatSendStatus = {
    tab_id: tabId, send_id: "dumas-send", correlationId: "dumas-token", state: "written",
    sequence: 1, ledger_id: "ledger", retained_from: 1, error: null,
    system_send: { content: wire, sent_at_ms: 1_800_000_000_000 },
  };
  const enrichedStatus: ChatSendStatus = {
    ...initialStatus,
    system_send: { content: wire, sent_at_ms: 1_800_000_000_000, segments, segments_version: 2 },
  };
  const observed: Array<ReturnType<typeof useChatSendSnapshot>["sends"]> = [];
  const persistedSnapshots: Array<ReturnType<typeof readChatSends>[number]> = [];
  const basePersist = repository.persist.bind(repository);
  repository.persist = async (persistTabId, previous, current) => {
    persistedSnapshots.push(current);
    return basePersist(persistTabId, previous, current);
  };
  function Probe() {
    const snapshot = useChatSendSnapshot(tabId);
    observed.push(snapshot.sends);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => ensureChatSendTabHydrated(tabId));
    observed.length = 0;
    persistedSnapshots.length = 0;
    const writesBefore = repository.writes.length;

    await act(async () => { await observeDeliveryStatus(initialStatus); });
    assert.equal(observed.length, 1, "restored system_send publishes once with status already attached");
    assert.equal(repository.writes.length, writesBefore + 1);
    assert.equal(persistedSnapshots.length, 1, "restored system_send persists once with status attached");
    assert.ok(persistedSnapshots[0]?.status?.system_send, "first persisted record already carries system_send status");
    for (const sends of observed) {
      const dumas = sends.find((send) => send.id === "dumas-send");
      assert.ok(dumas?.status?.system_send, "restored send is never published raw without status");
      assert.equal(dumas?.status?.state, "written");
    }

    await act(async () => { await observeDeliveryStatus(enrichedStatus); });
    assert.equal(observed.length, 2, "same-sequence host-segment enrichment publishes the updated send");
    assert.deepEqual(readChatSends(tabId)[0]?.status?.system_send?.segments, segments);
    assert.equal(readChatSends(tabId)[0]?.status?.system_send?.segments_version, 2);

    await act(async () => { await observeDeliveryStatus(enrichedStatus); });
    assert.equal(observed.length, 2, "replayed identical same-sequence enrichment does not republish");
  } finally {
    await act(async () => root.unmount());
    __setChatSendRepositoryForTest(null);
  }
});

test("settled and uncertain sends expire after seven days while waiting sends survive reconnect and reload", async () => {
  const tabId = "age-prune-store";
  let clock = 1_800_000_000_000;
  const repository = new MemoryChatSendRepository(() => clock);
  __setChatSendClockForTest(() => clock);
  __setChatSendRepositoryForTest(repository);
  try {
    await ensureChatSendTabHydrated(tabId);
    addChatSend(tabId, { id: "done-send", correlationId: "tok-done", content: "delivered text", sentAtMs: clock });
    addChatSend(tabId, { id: "uncertain-send", correlationId: "tok-unc", content: "uncertain text", sentAtMs: clock });
    observeDeliveryStatus({
      tab_id: tabId, send_id: "tx-done", correlationId: "tok-done", state: "delivered",
      sequence: 1, ledger_id: "ledger", retained_from: 1, error: null,
    });
    observeDeliveryStatus({
      tab_id: tabId, send_id: "tx-unc", correlationId: "tok-unc", state: "submit_unconfirmed",
      sequence: 2, ledger_id: "ledger", retained_from: 1, error: null,
    });
    assert.deepEqual(readChatSends(tabId).map((send) => send.id), ["done-send", "uncertain-send"]);
    const heldWaiting: ChatSendStatus = {
      tab_id: tabId, send_id: "tx-held", correlationId: "tok-held", state: "held",
      sequence: 3, ledger_id: "ledger", retained_from: 1, error: null,
    };
    addChatSend(tabId, { id: "waiting-send", correlationId: "tok-held", content: "waiting text", sentAtMs: 1 });
    observeDeliveryStatus(heldWaiting);

    clock += SETTLED_SEND_MAX_AGE_MS - 1;
    reconcileDeliveryStatuses(tabId, [heldWaiting]);
    assert.deepEqual(readChatSends(tabId).map((send) => send.id), ["done-send", "uncertain-send", "waiting-send"]);

    clock += 1;
    reconcileDeliveryStatuses(tabId, [heldWaiting]);
    assert.deepEqual(readChatSends(tabId).map((send) => send.id), ["waiting-send"]);

    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    assert.deepEqual(readChatSends(tabId).map((send) => send.id), ["waiting-send"]);
    assert.equal(repository.records.get(JSON.stringify([tabId, "done-send"]))?.deleted, true);
  } finally {
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
  }
});

for (const mode of ["pending", "failing"] as const) {
  test(`expired dismissed records stay suppressed when pruneSettled is ${mode} during hydration`, async () => {
    const tabId = `dismissed-race-${mode}`;
    const clock = 1_800_000_000_000;
    const expiredAt = clock - SETTLED_SEND_MAX_AGE_MS - 1_000;
    const database = new MemoryChatSendDatabase(() => clock);
    let releasePrune = () => {};
    database.pruneSettled = async () => {
      if (mode === "failing") throw new Error("pruneSettled failed");
      await new Promise<void>((resolve) => { releasePrune = resolve; });
    };
    const repo = createChatSendRepository({
      openDatabase: async () => database,
      createChannel: () => null,
      now: () => clock,
    });
    const sysStatus: ChatSendStatus = {
      tab_id: tabId, send_id: "sys-dismissed", correlationId: "sys-tok", state: "delivered",
      sequence: 1, ledger_id: "ledger", retained_from: 1, error: null,
      system_send: { content: "closed system note", sent_at_ms: expiredAt },
    };
    const userStatus: ChatSendStatus = {
      tab_id: tabId, send_id: "tx-user-dismissed", correlationId: "user-tok", state: "delivered",
      sequence: 2, ledger_id: "ledger", retained_from: 1, error: null,
    };
    database.records.set(JSON.stringify([tabId, "sys-dismissed"]), encodeChatSend(tabId, {
      id: "sys-dismissed", correlationId: "sys-tok", content: "closed system note",
      sentAtMs: expiredAt, settledAtMs: expiredAt, dismissed: true, status: sysStatus,
    }, 0, 0));
    database.records.set(JSON.stringify([tabId, "user-dismissed"]), encodeChatSend(tabId, {
      id: "user-dismissed", correlationId: "user-tok", content: "closed user message",
      sentAtMs: expiredAt, settledAtMs: expiredAt, dismissed: true, status: userStatus,
    }, 0, 1));

    __setChatSendClockForTest(() => clock);
    __setChatSendRepositoryForTest(repo);
    try {
      await ensureChatSendTabHydrated(tabId);
      assert.equal(database.dismissals.size, 0, "database dismissal store has not been written yet");

      await observeDeliveryStatus(sysStatus);
      assert.equal(
        readChatSends(tabId).some((send) => send.id === "sys-dismissed"),
        false,
        "a host status arriving before pruneSettled must not resurrect a dismissed bubble",
      );

      const markers = readChatSendDismissalMarkers(tabId, [{
        id: "provider-row", type: "user", content: "closed user message", correlationId: "user-tok",
      }]);
      assert.deepEqual(
        markers.map((marker) => marker.sendId),
        ["user-dismissed"],
        "dismissal marker must remain immediately visible before pruneSettled commits",
      );
    } finally {
      releasePrune();
      repo.close();
      __setChatSendClockForTest(null);
      __setChatSendRepositoryForTest(null);
    }
  });
}
