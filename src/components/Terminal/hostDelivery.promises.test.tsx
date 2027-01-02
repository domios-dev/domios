import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import {
  beginHostAttach,
  createHostList,
  formatAttachmentMarker,
  receiveHostPage,
  type HostTranscriptChange,
  type HostTranscriptPage,
  type HostTranscriptRow,
  type MessageSegment,
} from "@codeterm/chat-core";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { setEventStreamId } from "../../lib/eventStreamReady";
import {
  DEFAULT_HOST_EPOCH,
  hostChange,
  hostChatEvent,
  hostPage,
  hostPageResult,
  hostRow,
  hostStartPage,
} from "./hostTranscript.testSupport";
import { HostDeliveryProjection } from "./hostDeliveryRows";
import { ChatHistoryTopSentinel } from "./ChatHistoryTopSentinel";
import {
  awaitsTranscriptEcho,
  canDeleteChatSend,
  canEditChatSend,
  canRetryChatSend,
  deliverySendForRow,
  deliveryState,
  resendsWithCli,
  type DeliverySend,
} from "./chatDeliveryModel";
import {
  __setChatSendClockForTest,
  __setChatSendRepositoryForTest,
  addChatSend,
  beginChatSendRetry,
  ensureChatSendTabHydrated,
  forgetChatSendsInMemory,
  persistLocalChatSendDismissal,
  readChatSends,
} from "./chatSendStore";
import { encodeChatSend } from "./chatSendDurableModel";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import type { ChatSendStatus } from "./chatSendStatus";
import {
  clearHostChatPictures,
  hostChatScope,
  readHostChatPicture,
  rememberHostChatPicture,
  retainHostChatPicture,
} from "./hostChatPictures";
import { useHostChatReader } from "./useHostChatReader";
import { resetHostChatFrameNotifierForTest } from "./hostChatFrameNotifier";
import { useChatSession } from "./useChatSession";
import { useChatMessageReveal } from "./useChatMessageReveal";
import { clearChatReveal, currentChatReveal } from "../../lib/chatMessageReveal";
import { NeedsYouNotificationRow, useNeedsYouNotificationItems } from "../Notifications/NeedsYouNotificationRow";
import type { Notification, Tab, Workspace } from "../../lib/types";
import { HoldWhileHidden } from "./HoldWhileHidden";
import type { MountedEnrichRange } from "./chatViewportEnrichment";
import type { TabActivity } from "../../lib/tabActivity";

const NOW = 1_798_655_400_000;

function statusOf(
  tabId: string,
  sendId: string,
  correlationId: string,
  state: ChatSendStatus["state"],
  sequence: number,
  extra: Partial<ChatSendStatus> = {},
): ChatSendStatus {
  return {
    tab_id: tabId,
    send_id: sendId,
    correlationId,
    state,
    sequence,
    ledger_id: "promises-ledger",
    retained_from: 1,
    error: state === "failed" ? "opaque failure" : null,
    ...extra,
  };
}

function listenChat(tabId: string): { emit: (change: HostTranscriptChange) => void } {
  let publish: ((change: HostTranscriptChange) => void) | undefined;
  __setListenForTest((async (name: string, handler: (event: { payload: unknown }) => void) => {
    if (name === `tab-chat-msg-${tabId}`) publish = (change) => handler({ payload: hostChatEvent(tabId, change) });
    return () => {};
  }) as Parameters<typeof __setListenForTest>[0]);
  return { emit: (change) => publish?.(change) };
}

async function withDom<T>(run: (browser: Window) => Promise<T>): Promise<T> {
  const browser = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: browser },
    document: { configurable: true, value: browser.document },
    navigator: { configurable: true, value: browser.navigator },
    HTMLElement: { configurable: true, value: browser.HTMLElement },
    Event: { configurable: true, value: browser.Event },
    CustomEvent: { configurable: true, value: browser.CustomEvent },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  clearHostChatPictures();
  forgetChatSendsInMemory();
  setEventStreamId("fixture-stream");
  __setChatSendClockForTest(() => NOW);
  try {
    return await run(browser);
  } finally {
    clearHostChatPictures();
    forgetChatSendsInMemory();
    setEventStreamId(null);
    __setChatSendRepositoryForTest(null);
    __setChatSendClockForTest(null);
    __setInvokeForTest(null);
    __setListenForTest(null);
    await browser.happyDOM.abort();
  }
}

test("two identical-text own sends keep two distinct bubbles through pending, partial arrival, full arrival, and single-send dismissal", () => {
  const projection = new HostDeliveryProjection();
  const marker = formatAttachmentMarker("C:/opaque/frag.png", "image");
  const text = `same pasted prompt\n${marker}`;
  const first: DeliverySend = {
    id: "local-1", correlationId: "local-1", content: text, sentAtMs: NOW, ownedLocally: true,
    status: statusOf("tab", "host-1", "local-1", "written", 1),
  };
  const second: DeliverySend = {
    id: "local-2", correlationId: "local-2", content: text, sentAtMs: NOW + 1, ownedLocally: true,
    status: statusOf("tab", "host-2", "local-2", "written", 2),
  };
  const list = (rows: HostTranscriptRow[]) => ({ rows, phase: "attached" as const, epoch: DEFAULT_HOST_EPOCH });

  const bothPending = projection.project(list([]), [first, second]);
  assert.deepEqual(bothPending.rows, []);
  assert.deepEqual(bothPending.tail.map((send) => send.id), ["local-1", "local-2"]);

  const row1 = hostRow("host-1", 1, text, { type: "user" });
  const partial = projection.project(list([row1]), [
    { ...first, status: statusOf("tab", "host-1", "local-1", "delivered", 3) },
    second,
  ]);
  assert.deepEqual(partial.rows.map((entry) => entry.row.id), ["host-1"]);
  assert.equal(partial.rows[0].receipt?.id, "local-1");
  assert.deepEqual(partial.tail.map((send) => send.id), ["local-2"], "second identical send must never collapse into first row");

  const row2 = hostRow("host-2", 2, text, { type: "user" });
  const delivered = [
    { ...first, status: statusOf("tab", "host-1", "local-1", "delivered", 3) },
    { ...second, status: statusOf("tab", "host-2", "local-2", "delivered", 4) },
  ];
  const settled = projection.project(list([row1, row2]), delivered);
  assert.deepEqual(settled.rows.map((entry) => entry.row.id), ["host-1", "host-2"]);
  assert.equal(settled.rows[0].receipt?.id, "local-1");
  assert.equal(settled.rows[1].receipt?.id, "local-2");
  assert.deepEqual(settled.tail, []);

  // Dismissing one failed tail send removes only that send and leaves its identical-text sibling visible.
  const failedPair = new HostDeliveryProjection();
  const f1: DeliverySend = { ...first, status: statusOf("tab", "host-f1", "local-1", "failed", 1) };
  const f2: DeliverySend = { ...second, status: statusOf("tab", "host-f2", "local-2", "failed", 2) };
  assert.deepEqual(failedPair.project(list([]), [f1, f2]).tail.map((send) => send.id), ["local-1", "local-2"]);
  assert.deepEqual(failedPair.project(list([]), [{ ...f1, dismissed: true }, f2]).tail.map((send) => send.id), ["local-2"]);
});

test("owner digest batch with several messages (including literal quoted frames) renders individual owner bubbles across live handoff and cold reload without retained sends", async () => {
  await withDom(async () => {
    const tabId = "digest-batch";
    const quotedFrame = '<domios from="tab" label="Peer" tab="a1b2c3d4">quoted example</domios>';
    const textA = "AUREL";
    const textB = "BORON";
    const textC = `CYGNUS\n${quotedFrame}`;
    const hostRows: HostTranscriptRow[] = [
      hostRow("send-A", 1, textA, { type: "user", segments: [{ type: "text", text: textA }], segmentsVersion: 6 }),
      hostRow("send-B", 2, textB, { type: "user", segments: [{ type: "text", text: textB }], segmentsVersion: 6 }),
      hostRow("send-C", 3, textC, { type: "user", segments: [{ type: "text", text: textC }], segmentsVersion: 6 }),
      hostRow("genuine-peer", 4, quotedFrame, {
        type: "user",
        segments: [{
          type: "frame", kind: "tab", from: "tab",
          attrs: { from: "tab", label: "Peer", tab: "a1b2c3d4" }, body: "quoted example", tip: null,
        }],
        segmentsVersion: 6,
      }),
    ];
    let initialPage: HostTranscriptPage = hostPage([], { revision: 1, start: 0, end: 0, older: "complete" });
    const { emit } = listenChat(tabId);
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") return [];
      if (command === "chat_start") return hostStartPage(args?.subscriptionId, initialPage);
      return [];
    }) as Parameters<typeof __setInvokeForTest>[0]);
    __setChatSendRepositoryForTest(new MemoryChatSendRepository(() => NOW));
    await ensureChatSendTabHydrated(tabId);

    let session: ReturnType<typeof useChatSession> | undefined;
    function Harness() {
      session = useChatSession({ tabId, agentSessionId: "digest-sess", sessionBindingNonce: "nonce-1" });
      return null;
    }
    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => { root.render(createElement(Harness)); });
      await act(async () => {
        session!.addOptimistic(textA, "opt-A");
        session!.addOptimistic(textB, "opt-B");
        session!.addOptimistic(textC, "opt-C");
        session!.observeChatSendStatus(statusOf(tabId, "send-A", "opt-A", "written", 1));
        session!.observeChatSendStatus(statusOf(tabId, "send-B", "opt-B", "written", 2));
        session!.observeChatSendStatus(statusOf(tabId, "send-C", "opt-C", "written", 3));
      });
      assert.deepEqual(session!.enrichedMessages.map((entry) => [entry.msg.content, entry.origin]), [
        [textA, undefined], [textB, undefined], [textC, undefined],
      ]);

      await act(async () => {
        emit?.(hostChange(2, { upserts: hostRows }));
        session!.observeChatSendStatus(statusOf(tabId, "send-A", "opt-A", "delivered", 4));
        session!.observeChatSendStatus(statusOf(tabId, "send-B", "opt-B", "delivered", 5));
        session!.observeChatSendStatus(statusOf(tabId, "send-C", "opt-C", "delivered", 6));
      });
      assert.equal(session!.enrichedMessages.length, 4, "no leftover tail bubbles after batch handoff");
      assert.deepEqual(
        session!.enrichedMessages.slice(0, 3).map((entry) => [entry.msg.content, entry.origin]),
        [[textA, undefined], [textB, undefined], [textC, undefined]],
        "owner batch rows stay plain owner bubbles and never become inbound-digest or Peer",
      );
      assert.equal(session!.enrichedMessages[3].origin?.kind, "tab");
      assert.equal(session!.enrichedMessages[3].msg.content, "quoted example");

      // Cold reload on another device with zero retained sends preserves all 4 bubbles identically.
      await act(async () => { root.unmount(); });
      clearHostChatPictures();
      forgetChatSendsInMemory();
      __setChatSendRepositoryForTest(new MemoryChatSendRepository(() => NOW));
      initialPage = hostPage(hostRows, { revision: 2, start: 0, end: 4, older: "complete" });
      const coldRoot = createRoot(host);
      try {
        await act(async () => { coldRoot.render(createElement(Harness)); });
        assert.deepEqual(
          session!.enrichedMessages.map((entry) => [entry.msg.content, entry.origin?.kind]),
          [[textA, undefined], [textB, undefined], [textC, undefined], ["quoted example", "tab"]],
        );
      } finally {
        await act(async () => { coldRoot.unmount(); });
      }
    } finally {
      host.remove();
    }
  });
});

test("queued, failed, uncertain, Retry, dismissed, and routed CLI-resend send lifecycles stay honest in the one-list window", async () => {
  await withDom(async () => {
    const tabId = "lifecycle-tab";
    const { emit } = listenChat(tabId);
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") return [];
      if (command === "chat_start") {
        return hostStartPage(args?.subscriptionId, hostPage([hostRow("turn-1", 1, "working...")], { revision: 1 }));
      }
      return [];
    }) as Parameters<typeof __setInvokeForTest>[0]);
    const repo = new MemoryChatSendRepository(() => NOW);
    __setChatSendRepositoryForTest(repo);
    await ensureChatSendTabHydrated(tabId);

    let session: ReturnType<typeof useChatSession> | undefined;
    function Harness() {
      session = useChatSession({ tabId, agentSessionId: "life-sess", sessionBindingNonce: "life-nonce" });
      return null;
    }
    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => { root.render(createElement(Harness)); });

      // Held/queued send waits below streaming turn output, then hands off cleanly once host writes its row.
      await act(async () => {
        session!.addOptimistic("queued input", "q-local");
        session!.observeChatSendStatus(statusOf(tabId, "q-host", "q-local", "held", 1, { pending_reason: "held_active_turn" }));
        emit?.(hostChange(2, { upserts: [hostRow("turn-2", 2, "more output")] }));
      });
      assert.deepEqual(session!.allMessages.map((row) => row.id), ["turn-1", "turn-2", "q-host"]);
      assert.equal(deliveryState(deliverySendForRow(readChatSends(tabId), session!.allMessages[2])!), "queued");

      await act(async () => {
        emit?.(hostChange(3, { upserts: [hostRow("q-host", 3, "queued input", { type: "user" })] }));
        session!.observeChatSendStatus(statusOf(tabId, "q-host", "q-local", "delivered", 2));
      });
      assert.deepEqual(session!.allMessages.map((row) => row.id), ["turn-1", "turn-2", "q-host"]);

      // Failed send is retryable; Retry adopts a fresh correlation and hands off with no ghost failed bubble.
      await act(async () => {
        session!.addOptimistic("retry me", "r-local");
        session!.observeChatSendStatus(statusOf(tabId, "r-fail", "r-local", "failed", 3, { error: "pty_closed" }));
      });
      const failedReceipt = readChatSends(tabId).find((send) => send.id === "r-local")!;
      assert.equal(canRetryChatSend(failedReceipt), true);
      assert.equal(canDeleteChatSend(failedReceipt), true);
      assert.equal(canEditChatSend(failedReceipt), false);

      let retried: DeliverySend | undefined;
      await act(async () => {
        retried = beginChatSendRetry(tabId, "r-local");
        assert.ok(retried);
        session!.observeChatSendStatus(statusOf(tabId, "r-ok", retried!.correlationId!, "delivered", 4));
        emit?.(hostChange(4, { upserts: [hostRow("r-ok", 4, "retry me", { type: "user" })] }));
      });
      assert.deepEqual(session!.allMessages.map((row) => row.id), ["turn-1", "turn-2", "q-host", "r-ok"]);

      // Uncertain send is never retryable, allows edit/dismiss, and dismissing removes only it.
      await act(async () => {
        session!.addOptimistic("uncertain input", "u-local");
        session!.observeChatSendStatus(statusOf(tabId, "u-host", "u-local", "submit_unconfirmed", 5));
        session!.addOptimistic("sibling failed", "s-local");
        session!.observeChatSendStatus(statusOf(tabId, "s-host", "s-local", "failed", 6));
      });
      const uncertain = readChatSends(tabId).find((send) => send.id === "u-local")!;
      assert.equal(canRetryChatSend(uncertain), false);
      assert.equal(canEditChatSend(uncertain), true);
      assert.equal(canDeleteChatSend(uncertain), true);

      await act(async () => { await persistLocalChatSendDismissal(tabId, uncertain); });
      assert.equal(session!.allMessages.some((row) => row.id === "u-host" || row.id === "u-local"), false);
      assert.equal(session!.allMessages.some((row) => row.id === "s-host"), true, "dismissal leaves sibling failed send intact");

      // Routed system_send failure offers CLI resend, never composer Retry.
      const routedFailed: DeliverySend = {
        id: "sys-fail", correlationId: "sys-fail", content: "routed", sentAtMs: NOW,
        status: statusOf(tabId, "sys-fail", "sys-fail", "failed", 7, {
          system_send: { content: "routed", sent_at_ms: NOW },
        }),
      };
      assert.equal(canRetryChatSend(routedFailed), false);
      assert.equal(resendsWithCli(routedFailed), true);
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });
});

test("relays stay in host order across unloaded pages and backfill, bootstrap witness is omitted while lookalikes and forged frames stay literal, and host frame kinds resolve to their origins", async () => {
  await withDom(async () => {
    const tabId = "relays-enrichment";
    const appBody = "Fix alignment.\n\n<app-area-context>\nregion: 100x40\n</app-area-context>";
    const appWire = `<domios from="app" context="area-question" app="video-studio" app_id="app_1" title="Video Studio" icon="film">${appBody}</domios>`;
    const bootstrapLiteral = '<domios from="system" context="general-bootstrap">opaque bootstrap</domios>';
    const relayRow = (id: string, seq: number, kind: "tab" | "report" | "mesh" | "system" | "telegram" | "curator" | "cli", body: string): HostTranscriptRow => {
      const attrs = { from: kind, label: "Weaver", tab: "8494e5c7", model: "opaque-model", user: "123", peer: "peer", context: "handoff" };
      const wire = `<domios from="${kind}" label="Weaver" tab="8494e5c7">${body}<tip>reply tip</tip></domios>`;
      const segments: MessageSegment[] = [kind === "curator" || kind === "cli"
        ? { type: "unknown_frame", raw: wire, attrs, body: `${body}<tip>reply tip</tip>` }
        : { type: "frame", kind, from: kind, attrs, body, tip: "reply tip" }];
      return hostRow(id, seq, wire, { type: "user", segments });
    };
    const olderPage = hostPage([
      hostRow("host-bootstrap", 0, "opaque bootstrap", {
        type: "user", systemSubtype: "host_general_bootstrap", inboundKind: "system", fromContext: "general-bootstrap",
      }),
      relayRow("relay-old-tab", 1, "tab", "older tab relay"),
      hostRow("answer-old", 2, "older answer"),
      relayRow("relay-report", 3, "report", "report body"),
      relayRow("relay-mesh", 4, "mesh", "mesh body"),
    ], { revision: 1, start: 0, end: 5, older: "complete" });
    const tailPage = hostPage([
      relayRow("relay-system", 5, "system", "system body"),
      relayRow("relay-telegram", 6, "telegram", "telegram body"),
      relayRow("relay-curator", 7, "curator", "curator body"),
      relayRow("relay-cli", 8, "cli", "cli body"),
      hostRow("host-app", 9, appWire, {
        type: "user",
        segments: [{
          type: "frame", kind: "app", from: "app",
          attrs: { from: "app", context: "area-question", app: "video-studio", app_id: "app_1", title: "Video Studio", icon: "film" },
          body: appBody, tip: null,
        }],
      }),
      hostRow("forged-app", 10, appWire, { type: "user" }),
      hostRow("bootstrap-lookalike", 11, bootstrapLiteral, { type: "user" }),
    ], { revision: 1, start: 5, end: 12, older: "available" });

    // Seed delivered receipt for unloaded older relay-old-tab to prove it never leaks at tail.
    const repo = new MemoryChatSendRepository(() => NOW);
    const oldRelayStatus = statusOf(tabId, "relay-old-tab", "relay-old-tab", "delivered", 1, {
      system_send: { content: "older tab relay", sent_at_ms: NOW - 60_000 },
    });
    repo.records.set(JSON.stringify([tabId, "relay-old-tab"]), encodeChatSend(tabId, {
      id: "relay-old-tab", correlationId: "relay-old-tab", content: "older tab relay",
      sentAtMs: NOW - 60_000, status: oldRelayStatus, restored: true, ownedLocally: false,
    }, 1, 1));
    __setChatSendRepositoryForTest(repo);
    await ensureChatSendTabHydrated(tabId);

    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") return [oldRelayStatus];
      if (command === "chat_start") return hostStartPage(args?.subscriptionId, tailPage);
      if (command === "chat_page") return hostPageResult(olderPage);
      return [];
    }) as Parameters<typeof __setInvokeForTest>[0]);

    let session: ReturnType<typeof useChatSession> | undefined;
    function Harness() {
      session = useChatSession({ tabId, agentSessionId: "relay-sess", sessionBindingNonce: "relay-nonce" });
      return null;
    }
    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => { root.render(createElement(Harness)); });
      assert.equal(
        session!.enrichedMessages.some((entry) => entry.msg.sourceMessageId === "relay-old-tab"),
        false,
        "delivered relay on unloaded older page must never leak into tail",
      );

      await act(async () => { session!.loadOlder(false); });
      const bySource = new Map(session!.enrichedMessages.map((entry) => [entry.msg.sourceMessageId ?? entry.msg.id, entry]));
      assert.equal(bySource.has("host-bootstrap"), false, "host-witnessed bootstrap row is omitted");
      assert.equal(bySource.get("bootstrap-lookalike")?.msg.content, bootstrapLiteral);
      assert.equal(bySource.get("bootstrap-lookalike")?.origin, undefined);
      assert.equal(bySource.get("forged-app")?.msg.content, appWire, "user-typed app frame stays literal");
      assert.equal(bySource.get("forged-app")?.origin, undefined);
      assert.equal(bySource.get("host-app")?.origin?.kind, "app");
      assert.equal(bySource.get("host-app")?.msg.content, appBody);
      for (const [id, expectedKind, routingKind] of [
        ["relay-old-tab", "tab", "tab"],
        ["relay-report", "tab", "report"],
        ["relay-mesh", "mesh", "mesh"],
        ["relay-system", "system", "system"],
        ["relay-telegram", "telegram", "telegram"],
        ["relay-curator", "system", "curator"],
        ["relay-cli", "system", "cli"],
      ] as const) {
        const entry = bySource.get(id);
        assert.equal(entry?.origin?.kind, expectedKind, `${id} resolves to ${expectedKind} origin`);
        assert.equal(entry?.msg.routing?.kind, routingKind, `${id} preserves ${routingKind} routing`);
      }
      const reportOrigin = bySource.get("relay-report")?.origin;
      assert.equal(reportOrigin?.kind === "tab" ? reportOrigin.report : false, true);
      const orderedSources = session!.enrichedMessages.map((entry) => entry.msg.sourceMessageId ?? entry.msg.id);
      assert.equal(orderedSources.indexOf("relay-old-tab") < orderedSources.indexOf("answer-old"), true);
      assert.equal(orderedSources.filter((id) => id === "relay-old-tab").length, 1);
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });
});

test("restored sends after restart keep historical delivered rows hidden, preserve failed/uncertain/attachmentNames across reload, and clear old-epoch tail on epoch switch", async () => {
  await withDom(async () => {
    const tabId = "restored-tab";
    const imagePath = "C:/chat/phone.jpg";
    const deliveredContent = `Describe: ${formatAttachmentMarker(imagePath, "image", "image1")}`;
    const repo = new MemoryChatSendRepository(() => NOW);
    const oldDelivered = statusOf(tabId, "old-delivered", "old-delivered", "delivered", 1);
    const restoredFailed = statusOf(tabId, "restored-fail", "restored-fail", "failed", 2, { error: "disconnected" });
    const withAttachment = statusOf(tabId, "attach-host", "attach-local", "delivered", 3);
    repo.records.set(JSON.stringify([tabId, "old-delivered"]), encodeChatSend(tabId, {
      id: "old-delivered", correlationId: "old-delivered", content: "yesterday", sentAtMs: NOW - 86_400_000,
      status: oldDelivered, restored: true,
    }, 1, 1));
    repo.records.set(JSON.stringify([tabId, "restored-fail"]), encodeChatSend(tabId, {
      id: "restored-fail", correlationId: "restored-fail", content: "retry after restart", sentAtMs: NOW - 5_000,
      status: restoredFailed, restored: true,
    }, 1, 2));
    repo.records.set(JSON.stringify([tabId, "attach-local"]), encodeChatSend(tabId, {
      id: "attach-local", correlationId: "attach-local", content: deliveredContent, sentAtMs: NOW - 1_000,
      status: withAttachment, restored: true,
      draft: {
        text: deliveredContent, attachments: [], recordedVoiceAttachments: [], reply: null,
        capsules: { image1: { label: "image1", kind: "image", path: imagePath, displayName: "IMG_4321.jpg" } },
      },
    }, 1, 3));
    __setChatSendRepositoryForTest(repo);
    await ensureChatSendTabHydrated(tabId);

    const { emit } = listenChat(tabId);
    let starts = 0;
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") return [oldDelivered, restoredFailed, withAttachment];
      if (command === "chat_start") {
        starts++;
        if (starts === 1) {
          return hostStartPage(args?.subscriptionId, hostPage([
            hostRow("attach-host", 1, deliveredContent, { type: "user" }),
            hostRow("similar-new-turn", 2, "retry after restart", { type: "user" }),
          ], { epoch: "epoch-A", revision: 1 }));
        }
        return hostStartPage(args?.subscriptionId, hostPage([
          hostRow("epoch-b-row", 0, "fresh session"),
        ], { epoch: "epoch-B", revision: 1 }));
      }
      return [];
    }) as Parameters<typeof __setInvokeForTest>[0]);

    let session: ReturnType<typeof useChatSession> | undefined;
    function Harness() {
      session = useChatSession({ tabId, agentSessionId: "restored-sess", sessionBindingNonce: "nonce" });
      return null;
    }
    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => { root.render(createElement(Harness)); });
      assert.deepEqual(
        session!.allMessages.map((row) => row.id),
        ["attach-host", "similar-new-turn"],
        "historical unloaded delivered stays hidden and restored failed stays out of the newest chat end",
      );
      assert.deepEqual(
        session!.unresolvedHistory?.map((send) => send.id),
        ["restored-fail"],
        "restored failed remains inspectable with its text and reason in unresolved history",
      );
      assert.equal(session!.documentAttachmentNames.get("attach-host")?.[imagePath], "IMG_4321.jpg");

      // Switching epoch clears old-epoch delivered tail retention while keeping newly admitted local send visible.
      const proj = new HostDeliveryProjection();
      const oldTail: DeliverySend = {
        id: "old-ep-local", correlationId: "old-ep-local", content: "old", sentAtMs: NOW, ownedLocally: true,
        status: statusOf(tabId, "old-ep-host", "old-ep-local", "delivered", 9),
      };
      const newLocal: DeliverySend = {
        id: "new-ep-local", correlationId: "new-ep-local", content: "new", sentAtMs: NOW + 1, ownedLocally: true,
      };
      const firstAttach = {};
      proj.project({ rows: [], phase: "attached", epoch: "epoch-A", attachIdentity: firstAttach }, [oldTail]);
      const duringAttach = proj.project({ rows: [], phase: "attaching", epoch: "epoch-A", attachIdentity: firstAttach }, [oldTail, newLocal]);
      assert.deepEqual(duringAttach.tail.map((send) => send.id), ["old-ep-local", "new-ep-local"]);
      const afterEpochSwitch = proj.project({ rows: [hostRow("epoch-b-row", 0)], phase: "attached", epoch: "epoch-B", attachIdentity: {} }, [oldTail, newLocal]);
      assert.deepEqual(afterEpochSwitch.tail.map((send) => send.id), ["new-ep-local"]);
      assert.deepEqual(afterEpochSwitch.history, [oldTail], "a delivery seen here without a published row remains inspectable after the next attach");

      // Trigger epoch-B in the live hook too.
      await act(async () => { emit?.(hostChange(1, { epoch: "epoch-B", upserts: [hostRow("epoch-b-row", 0, "fresh session")] })); });
      assert.equal(session!.allMessages[0].id, "epoch-b-row");
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });
});

test("held reader (live=false) skips streamed renders and catches up in one render on return, HoldWhileHidden unmounts while hidden, and awaitsTranscriptEcho tracks only unsettled writes", async () => {
  await withDom(async () => {
    const tabId = "held-reader";
    const { emit } = listenChat(tabId);
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") {
        return hostStartPage(args?.subscriptionId, hostPage([hostRow("a", 1, "first")], { revision: 1 }));
      }
      return [];
    }) as Parameters<typeof __setInvokeForTest>[0]);

    let renders = 0;
    function ReaderView({ live }: { live: boolean }) {
      renders++;
      const { state } = useHostChatReader({ tabId, sessionId: "held-sess", nonce: "n", active: true, live });
      return createElement("output", null, `${state.rows.length}:${state.rows[state.rows.length - 1]?.id ?? ""}`);
    }
    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => { root.render(createElement(ReaderView, { live: true })); });
      assert.equal(host.textContent, "1:a");

      await act(async () => { root.render(createElement(ReaderView, { live: false })); });
      const heldRenders = renders;
      await act(async () => {
        emit?.(hostChange(2, { upserts: [hostRow("b", 2, "second")] }));
        emit?.(hostChange(3, { upserts: [hostRow("c", 3, "third")] }));
      });
      assert.equal(renders, heldRenders, "held reader skips React renders while live=false");
      assert.equal(host.textContent, "1:a");

      await act(async () => { root.render(createElement(ReaderView, { live: true })); });
      assert.equal(renders, heldRenders + 1, "returning to live=true catches up in one render");
      assert.equal(host.textContent, "3:c");
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }

    // HoldWhileHidden releases children while hidden and paints fresh props on return.
    let childRenders = 0;
    function Child({ value }: { value: number }) {
      childRenders++;
      return createElement("span", null, String(value));
    }
    const hiddenHost = document.createElement("div");
    document.body.append(hiddenHost);
    const hiddenRoot = createRoot(hiddenHost);
    try {
      await act(async () => { hiddenRoot.render(<HoldWhileHidden visible><Child value={1} /></HoldWhileHidden>); });
      await act(async () => { hiddenRoot.render(<HoldWhileHidden visible={false}><Child value={2} /></HoldWhileHidden>); });
      await act(async () => { hiddenRoot.render(<HoldWhileHidden visible={false}><Child value={3} /></HoldWhileHidden>); });
      assert.equal(childRenders, 1);
      assert.equal(hiddenHost.textContent, "");
      await act(async () => { hiddenRoot.render(<HoldWhileHidden visible><Child value={4} /></HoldWhileHidden>); });
      assert.equal(childRenders, 2);
      assert.equal(hiddenHost.textContent, "4");
    } finally {
      await act(async () => { hiddenRoot.unmount(); });
      hiddenHost.remove();
    }

    // awaitsTranscriptEcho stays true only for undismissed unsettled writes/sending/uncertain sends.
    const makeSend = (state?: ChatSendStatus["state"], extra: Partial<DeliverySend> = {}): DeliverySend => ({
      id: "b", correlationId: "tok", content: "opaque", sentAtMs: NOW, ...extra,
      ...(state ? { status: statusOf(tabId, "tx", "tok", state, 1) } : {}),
    });
    assert.equal(awaitsTranscriptEcho([]), false);
    assert.equal(awaitsTranscriptEcho([makeSend()]), true);
    assert.equal(awaitsTranscriptEcho([makeSend("held")]), false);
    assert.equal(awaitsTranscriptEcho([makeSend("written")]), true);
    assert.equal(awaitsTranscriptEcho([makeSend("submit_unconfirmed")]), true);
    assert.equal(awaitsTranscriptEcho([makeSend("delivered")]), false);
    assert.equal(awaitsTranscriptEcho([makeSend("failed")]), false);
    assert.equal(awaitsTranscriptEcho([makeSend("written", { dismissed: true })]), false);
  });
});

test("hostChatPictures cache pressure protects retained tabs and evicts released idle pictures in LRU order", () => {
  clearHostChatPictures();
  const makeState = (id: string) => {
    const attaching = beginHostAttach(createHostList());
    return receiveHostPage(attaching, attaching.generation, hostPage([hostRow(id, 1, id)], { epoch: `ep-${id}` }));
  };
  const pinnedScope = hostChatScope("pinned", "s", "n");
  const releasePinned = retainHostChatPicture(pinnedScope, "pinned");
  rememberHostChatPicture(pinnedScope, makeState("pinned"));

  const idleScopes: string[] = [];
  for (let i = 0; i < 10; i++) {
    const scope = hostChatScope(`idle-${i}`, "s", "n");
    idleScopes.push(scope);
    const release = retainHostChatPicture(scope, `idle-${i}`);
    rememberHostChatPicture(scope, makeState(`idle-${i}`));
    release();
  }
  try {
    assert.equal(readHostChatPicture(pinnedScope).rows[0]?.id, "pinned", "retained tab picture is never evicted");
    assert.equal(readHostChatPicture(idleScopes[0]).rows.length, 0, "oldest idle picture evicted first");
    assert.equal(readHostChatPicture(idleScopes[1]).rows.length, 0, "second oldest idle picture evicted");
    assert.equal(readHostChatPicture(idleScopes[9]).rows[0]?.id, "idle-9", "most recent idle picture stays cached");
  } finally {
    releasePinned();
    clearHostChatPictures();
  }
});

for (const outcome of ["interrupted", "refused", "lost"] as const) test(`useHostChatWindowView enriches deferred rows and handles ${outcome} older history`, async () => {
  await withDom(async (browser) => {
    browser.requestAnimationFrame = (() => 1) as unknown as Window["requestAnimationFrame"];
    browser.cancelAnimationFrame = () => {};
    const tabId = "viewport-retry";
    const initialRows = Array.from({ length: 120 }, (_, i) => hostRow(`row-${i + 100}`, i + 100, `opaque-${i + 100}`, { type: "user" }));
    const olderRows = Array.from({ length: 100 }, (_, i) => hostRow(`row-${i}`, i, `opaque-${i}`, { type: "user" }));
    let backfillCalls = 0;
    let aroundCalls = 0;
    let startCalls = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") return [];
      if (command === "chat_start") {
        startCalls++;
        return hostStartPage(args?.subscriptionId, hostPage(initialRows, { start: 100, end: 220, older: "available" }));
      }
      if (command === "chat_page") {
        if ((args?.target as { kind?: string })?.kind === "around") {
          aroundCalls++;
          return aroundCalls === 1 ? { transcript: { kind: "unavailable", reason: "history_unavailable" } }
            : hostPageResult(hostPage([hostRow("jump-40", 40, "opaque-jump", { type: "user" })], { start: 40, end: 41, older: "complete" }));
        }
        backfillCalls++;
        if (backfillCalls === 1) {
          if (outcome === "interrupted") throw new Error("temporary backfill failure");
          if (outcome === "refused") return { transcript: { kind: "unavailable", reason: "history_unavailable" } };
        }
        return hostPageResult(hostPage(olderRows, { start: 0, end: 100, older: outcome === "lost" ? "lost" : "complete" }));
      }
      return [];
    }) as Parameters<typeof __setInvokeForTest>[0]);
    __setChatSendRepositoryForTest(new MemoryChatSendRepository(() => NOW));

    let session: ReturnType<typeof useChatSession> | undefined;
    let rerender!: () => void;
    let mounted!: { current: MountedEnrichRange | null };
    const errors: unknown[] = [];
    function Harness() {
      const [, setTick] = useState(0);
      rerender = () => setTick((value) => value + 1);
      const followTailRef = useRef(true);
      const scrollRef = useRef<HTMLDivElement>(null);
      mounted = useRef<MountedEnrichRange | null>(null);
      const view = useChatSession({
        tabId, agentSessionId: "vp-sess", sessionBindingNonce: "vp-nonce",
        followTailRef, mountedRangeKeysRef: mounted, onError: (error) => errors.push(error),
      });
      session = view;
      return createElement("div", { ref: scrollRef }, createElement(ChatHistoryTopSentinel, {
        scrollRef, active: true, railsVisible: true, hasMore: view.canBackfillOlder,
        loading: view.backfillLoading, stalled: false, resting: view.olderResting,
        beginning: view.backfillNotice === "exhausted", olderLost: view.backfillNotice === "lost",
        olderMessageLabel: view.olderMessageLabel, sessionKey: view.displaySessionKey,
        onLoadOlder: () => view.loadOlder(false),
        createObserver: () => ({ observe() {}, disconnect() {} }),
      }));
    }
    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host);
    const entryOf = (id: string) => session!.enrichedMessages.find((entry) => (entry.msg.sourceMessageId ?? entry.msg.id) === id);
    try {
      await act(async () => { root.render(createElement(Harness)); });
      assert.equal(entryOf("row-130")?.msg.parsePending, true, "rows above tail start deferred");
      assert.equal(entryOf("row-210")?.msg.parsePending, undefined, "tail rows enrich synchronously");

      const cachedTailEntry = entryOf("row-210");
      mounted.current = { key: session!.displaySessionKey, startKey: "row-200", endKey: "row-219", atTail: true };
      await act(async () => { rerender(); });
      assert.equal(entryOf("row-210"), cachedTailEntry, "moving within enriched tail reuses cached entry");
      assert.equal(entryOf("row-130")?.msg.parsePending, true);

      mounted.current = { key: session!.displaySessionKey, startKey: "row-130", endKey: "row-140", atTail: false };
      await act(async () => { rerender(); });
      assert.equal(entryOf("row-130")?.msg.parsePending, undefined, "moving onto deferred rows enriches them");
      assert.equal(entryOf("row-139")?.msg.parsePending, undefined);

      await act(async () => { session!.loadOlder(false); });
      assert.equal(backfillCalls, 1);
      if (outcome === "lost") {
        assert.equal(session!.backfillNotice, "lost");
        assert.equal(session!.canBackfillOlder, false);
        assert.match(host.textContent ?? "", /Older messages are no longer available/);
        assert.equal(host.querySelector("[data-testid='chat-load-older']"), null);
        await act(async () => { assert.equal(session!.resumeOlder(), false); });
        assert.equal(backfillCalls, 1);
        return;
      }
      assert.equal(session!.backfillNotice, outcome === "refused" ? "stalled_cursor" : "interrupted");
      assert.equal(session!.olderResting, true);
      assert.equal(session!.allMessages.length, 120);
      assert.equal(errors.length, outcome === "interrupted" ? 1 : 0);
      assert.equal(session!.canBackfillOlder, true);
      await act(async () => { assert.equal(session!.loadOlder(true), false); rerender(); });
      assert.equal(backfillCalls, 1, "a refused or interrupted page never automatically repeats");
      assert.equal(startCalls, 1, "a refusal does not reattach the unchanged source epoch");
      const retry = host.querySelector<HTMLButtonElement>("[data-testid='chat-load-older']");
      assert.ok(retry);
      assert.match(retry.textContent ?? "", /Load previous messages/);

      await act(async () => { retry.click(); });
      assert.equal(backfillCalls, 2);
      assert.equal(session!.backfillNotice, "exhausted");
      assert.equal(session!.olderResting, false);
      assert.equal(session!.allMessages[0].id, "row-0");
      assert.equal(session!.allMessages.length, 220);
      if (outcome === "refused") {
        await act(async () => { await assert.rejects(session!.prepareMessage("jump-40"), /history_unavailable/); });
        assert.equal(aroundCalls, 1);
        assert.equal(session!.backfillNotice, "exhausted", "a refused jump does not declare history lost");
        await act(async () => { assert.equal(await session!.prepareMessage("jump-40"), true); });
        assert.equal(aroundCalls, 2);
        assert.ok(session!.allMessages.some(row => row.id === "jump-40"));
      }
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });
});

for (const corrected of [true, false]) test(`the same notification retries a refused host jump and then ${corrected ? "lands" : "reports a missing message"}`, async () => {
  await withDom(async () => {
    const tabId = "notification-retry", messageId = "notification-target";
    const notification = { id: "notification-one", tab_id: tabId, workspace_id: "ws-notification", target_tab_id: tabId,
      chat_message_id: messageId, title: "Opaque target", level: "action_needed", severity: "Info", timestamp: NOW, read: false } as Notification;
    const tabs = { [tabId]: { id: tabId, workspace_id: "ws-notification", tab_type: "Terminal", agent_type: "claude" } as Tab };
    const workspaces = [{ id: "ws-notification", tabs: [tabId] }] as Workspace[];
    const links = { notifications: [notification], tabs, workspaces, scope: { workspaceId: "ws-notification" }, onSelectTab: () => {} };
    let aroundCalls = 0;
    __setListenForTest(async () => () => {});
    __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
      if (command === "chat_start") return hostStartPage(args?.subscriptionId,
        hostPage([hostRow("tail", 100, "Opaque tail")], { start: 100, end: 101, older: "available" }));
      if (command === "chat_page") {
        assert.deepEqual(args?.target, { kind: "around", id: messageId });
        aroundCalls++;
        if (aroundCalls === 1) return { transcript: { kind: "unavailable", reason: "history_unavailable" } };
        return corrected ? hostPageResult(hostPage([hostRow(messageId, 40, "Opaque target")], { start: 40, end: 41, older: "available" }))
          : { transcript: { kind: "unavailable", reason: "not_found" } };
      }
      return [];
    }) as Parameters<typeof __setInvokeForTest>[0]);
    __setChatSendRepositoryForTest(new MemoryChatSendRepository(() => NOW));
    clearChatReveal();
    function Harness() {
      const followTailRef = useRef(true);
      const session = useChatSession({ tabId, agentSessionId: "notification-session", sessionBindingNonce: "notification-nonce", followTailRef });
      const items = useNeedsYouNotificationItems(links);
      useChatMessageReveal({ tabId, epoch: session.epoch, ready: session.snapshotReady, contentVersion: session.committedRows,
        prepareMessage: session.prepareMessage,
        revealMessage: (id, _alignment, observer) => {
          const found = session.committedRows.some(row => row.id === id);
          if (found) observer?.onSettled?.(true);
          return found;
        } });
      return createElement("div", null,
        createElement(NeedsYouNotificationRow, { item: items[0], tabs, onSelectTab: links.onSelectTab }),
        session.committedRows.map(row => createElement("div", { key: row.id, "data-message-id": row.id }, row.content)));
    }
    const host = document.createElement("main"); document.body.append(host);
    const root = createRoot(host);
    const link = () => host.querySelector<HTMLElement>("[data-testid='needs-you-notification-link']")!;
    try {
      await act(async () => { root.render(createElement(Harness)); });
      await act(async () => { link().click(); });
      assert.equal(aroundCalls, 1);
      assert.equal(currentChatReveal()?.outcome, "cancelled");
      assert.equal(currentChatReveal()?.notificationId, notification.id);
      assert.notEqual(link().getAttribute("aria-disabled"), "true");
      assert.equal(host.querySelector("[data-testid='needs-you-notification-unavailable']"), null);
      await act(async () => { link().click(); });
      assert.equal(aroundCalls, 2);
      assert.equal(currentChatReveal()?.notificationId, notification.id);
      assert.equal(currentChatReveal()?.outcome, corrected ? "revealed" : "missing");
      if (corrected) {
        assert.equal(host.querySelectorAll(`[data-message-id='${messageId}']`).length, 1);
        assert.notEqual(link().getAttribute("aria-disabled"), "true");
      } else {
        assert.equal(link().getAttribute("aria-disabled"), "true");
        assert.match(host.textContent ?? "", /that message is not in the loaded chat/);
        await act(async () => { link().click(); });
        assert.equal(aroundCalls, 2);
      }
    } finally {
      await act(async () => { root.unmount(); }); host.remove(); clearChatReveal();
    }
  });
});

test("unmatched new user rows pace at most one frame even under typing and cooldown, and never pace for delivered-in-history, foreign-binding, failed, represented, or inherited rows", async () => {
  await withDom(async () => {
    const g = globalThis as Record<string, unknown>;
    const prevRaf = g.requestAnimationFrame, prevCaf = g.cancelAnimationFrame;
    const prevNow = performance.now.bind(performance);
    let clock = 10_000;
    let slowCommitMs = 0;
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 1;
    g.requestAnimationFrame = (cb: FrameRequestCallback) => { const id = nextFrame++; frames.set(id, cb); return id; };
    g.cancelAnimationFrame = (id: number) => { frames.delete(id); };
    Object.defineProperty(performance, "now", { configurable: true, value: () => clock });
    const pendingFrames = () => frames.size;
    const runFrames = async () => {
      await act(async () => {
        const pending = [...frames.entries()];
        frames.clear();
        for (const [, cb] of pending) cb(clock);
      });
    };

    const tabId = "tab-unmatched-handoff", sessionId = "session-relay";
    resetHostChatFrameNotifierForTest();
    __setChatSendRepositoryForTest(new MemoryChatSendRepository(() => NOW));
    const { emit } = listenChat(tabId);
    let currentRevision = 1;
    __setInvokeForTest((async (command: string, args: Record<string, unknown>) => {
      if (command === "chat_send_status" || command === "chat_send_dismissals") return [];
      if (command === "chat_start") {
        return hostStartPage(args.subscriptionId, hostPage([hostRow("m0", 0, "seed")], { epoch: DEFAULT_HOST_EPOCH, revision: 1, start: 0, end: 1 }));
      }
      return {};
    }) as Parameters<typeof __setInvokeForTest>[0]);

    const commits: string[][] = [];
    const commitCount = () => commits.length;
    let sessionRef!: ReturnType<typeof useChatSession>;
    let setActivity!: (next: TabActivity["kind"]) => void;
    function Harness() {
      const [activityKind, setActivityKind] = useState<TabActivity["kind"]>("working");
      setActivity = setActivityKind;
      const session = useChatSession({
        tabId, agentSessionId: sessionId, sessionBindingNonce: "nonce-relay", active: true, activityKind,
      });
      sessionRef = session;
      if (slowCommitMs > 0) { clock += slowCommitMs; slowCommitMs = 0; }
      useEffect(() => { commits.push(session.allMessages.map((row) => `${row.id}:${row.content}`)); }, [session.allMessages]);
      return null;
    }

    const host = document.createElement("main");
    document.body.append(host);
    const root = createRoot(host);
    const relayRow = (id: string, seq: number, content: string, itemId: string, extra: Partial<Omit<HostTranscriptRow, "id" | "seq" | "content">> = {}): HostTranscriptRow => ({
      id, seq, type: "user", content, timestamp: String(seq), sourceSessionId: sessionId, runtimeSourceItemId: itemId, ...extra,
    });
    const matched = (itemId: string) => ({
      ordinal: 0,
      source: { source_session_id: sessionId, record: { kind: "structured" as const, thread_id: sessionId, item_id: itemId } },
    });
    const countText = (entries: string[], text: string) => entries.filter((item) => item.endsWith(`:${text}`)).length;
    const emitRow = (row: HostTranscriptRow) => emit(hostChange(++currentRevision, { epoch: DEFAULT_HOST_EPOCH, upserts: [row] }));

    try {
      await act(async () => { root.render(createElement(Harness)); });

      // 1. Row then status in the same task before the frame: never two copies, row + removal land in one commit on the frame.
      await act(async () => {
        sessionRef.observeChatSendStatus(statusOf(tabId, "tx-relay-12", "corr-12", "written", 1, {
          system_send: { content: "relay 12", sent_at_ms: NOW },
        }));
      });
      const start1 = commitCount();
      await act(async () => {
        emitRow(relayRow("provider-12", 1, "relay 12", "item-12"));
        sessionRef.observeChatSendStatus(statusOf(tabId, "tx-relay-12", "corr-12", "delivered", 2, {
          matched_row: matched("item-12"), system_send: { content: "relay 12", sent_at_ms: NOW },
        }));
      });
      assert.equal(pendingFrames(), 1);
      const beforeFrame1 = commitCount();
      await runFrames();
      assert.equal(commitCount(), beforeFrame1 + 1);
      for (const snap of commits.slice(start1)) assert.equal(countText(snap, "relay 12"), 1);
      assert.ok(commits[commits.length - 1].includes("provider-12:relay 12") && !commits[commits.length - 1].includes("tx-relay-12:relay 12"));

      // 2. Row then status in the NEXT task under active cooldown + typing: still lands on the very first rAF, never two copies.
      slowCommitMs = 200;
      await act(async () => { emit(hostChange(++currentRevision, { epoch: DEFAULT_HOST_EPOCH, upserts: [hostRow("prose-slow", 2, "chunk")] })); });
      await runFrames();
      await new Promise<void>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(); };
        channel.port2.postMessage(null);
      });
      await act(async () => { emit(hostChange(++currentRevision, { epoch: DEFAULT_HOST_EPOCH, upserts: [hostRow("prose-slow", 2, "chunk-2")] })); });
      assert.equal(pendingFrames(), 0, "sanity check: ordinary prose waits on the 200ms duty-cycle cooldown timer");
      await act(async () => {
        sessionRef.observeChatSendStatus(statusOf(tabId, "tx-relay-13", "corr-13", "delivered", 3, {
          system_send: { content: "relay 13", sent_at_ms: NOW + 1 },
        }));
      });
      const start2 = commitCount();
      document.dispatchEvent(new Event("keydown"));
      await act(async () => { emitRow(relayRow("provider-13", 3, "relay 13", "item-13")); });
      assert.equal(commitCount(), start2, "next-task unmatched row waits for the next frame");
      assert.equal(pendingFrames(), 1, "bypasses 200ms prose cooldown timer to schedule the immediate next rAF");
      await act(async () => {
        sessionRef.observeChatSendStatus(statusOf(tabId, "tx-relay-13", "corr-13", "delivered", 4, {
          matched_row: matched("item-13"), system_send: { content: "relay 13", sent_at_ms: NOW + 1 },
        }));
      });
      document.dispatchEvent(new Event("keydown"));
      const beforeFrame2 = commitCount();
      await runFrames();
      assert.equal(commitCount(), beforeFrame2 + 1, "first rAF delivers even after keydown (no second-frame input yield)");
      for (const snap of commits.slice(start2)) assert.equal(countText(snap, "relay 13"), 1);
      assert.ok(commits[commits.length - 1].includes("provider-13:relay 13") && !commits[commits.length - 1].includes("tx-relay-13:relay 13"));

      // 3. Status first, then row: matched receipt flushes immediately (0 frames queued).
      await act(async () => {
        sessionRef.observeChatSendStatus(statusOf(tabId, "tx-relay-14", "corr-14", "delivered", 5, {
          matched_row: matched("item-14"), system_send: { content: "relay 14", sent_at_ms: NOW + 2 },
        }));
      });
      const start3 = commitCount();
      await act(async () => { emitRow(relayRow("provider-14", 4, "relay 14", "item-14")); });
      assert.equal(pendingFrames(), 0);
      assert.equal(commitCount(), start3 + 1);
      assert.equal(countText(commits[commits.length - 1], "relay 14"), 1);

      // 4. Unnamed live delivered confirmed while already idle (moved into closed Delivered history) never paces later rows.
      await act(async () => { setActivity("idle"); });
      await act(async () => {
        sessionRef.observeChatSendStatus(statusOf(tabId, "tx-idle-delivered", "corr-idle", "delivered", 6, {
          system_send: { content: "idle delivered", sent_at_ms: NOW + 3 },
        }));
      });
      assert.ok(sessionRef.unresolvedHistory?.some((send) => send.id === "tx-idle-delivered"), "idle unnamed delivery lives in closed history");
      const startIdle = commitCount();
      await act(async () => { emitRow(relayRow("provider-after-idle", 5, "unrelated after idle", "item-idle")); });
      assert.equal(pendingFrames(), 0, "delivered-in-history does not pace unrelated new user rows");
      assert.equal(commitCount(), startIdle + 1);

      // 5. Unnamed live delivered confirmed while working then moved to history on idle never paces later rows.
      await act(async () => { setActivity("working"); });
      await act(async () => {
        sessionRef.observeChatSendStatus(statusOf(tabId, "tx-work-delivered", "corr-work", "delivered", 7, {
          system_send: { content: "work delivered", sent_at_ms: NOW + 4 },
        }));
      });
      await act(async () => { setActivity("idle"); });
      assert.ok(sessionRef.unresolvedHistory?.some((send) => send.id === "tx-work-delivered"));
      const startPostIdle = commitCount();
      await act(async () => { emitRow(relayRow("provider-post-idle", 6, "unrelated post idle", "item-post-idle")); });
      assert.equal(pendingFrames(), 0, "expired delivery in closed history does not pace later rows");
      assert.equal(commitCount(), startPostIdle + 1);

      // 6. Same-session foreign-binding active receipt + failed receipt never pace new user rows.
      await act(async () => {
        addChatSend(tabId, {
          id: "foreign-binding-send", correlationId: "foreign-binding-send", content: "old launch", sentAtMs: NOW + 5,
          localAttempt: { ptyId: "old-pty", bindingNonce: "old-nonce" },
          target: { expectedRecipient: { provider_id: "claude", session_id: sessionId, binding_nonce: "old-nonce" } },
        });
        sessionRef.observeChatSendStatus(statusOf(tabId, "tx-failed", "corr-failed", "failed", 8, {
          system_send: { content: "failed msg", sent_at_ms: NOW + 6 },
        }));
      });
      const startForeign = commitCount();
      await act(async () => { emitRow(relayRow("provider-15", 7, "no current standing", "item-15")); });
      assert.equal(pendingFrames(), 0, "foreign-binding active and failed receipts never pace");
      assert.equal(commitCount(), startForeign + 1);

      // 7. Inherited user row paints immediately even while an active waiting receipt stands below.
      await act(async () => {
        sessionRef.observeChatSendStatus(statusOf(tabId, "tx-wait-16", "corr-16", "written", 9, {
          system_send: { content: "waiting 16", sent_at_ms: NOW + 7 },
        }));
      });
      const startInherited = commitCount();
      await act(async () => {
        emitRow(relayRow("inherited-1", 8, "from parent", "item-parent", { inheritedFromSessionId: "parent-session" }));
      });
      assert.equal(pendingFrames(), 0, "inherited user rows never defer");
      assert.equal(commitCount(), startInherited + 1);
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
      resetHostChatFrameNotifierForTest();
      Object.defineProperty(performance, "now", { configurable: true, value: prevNow });
      g.requestAnimationFrame = prevRaf;
      g.cancelAnimationFrame = prevCaf;
    }
  });
});
