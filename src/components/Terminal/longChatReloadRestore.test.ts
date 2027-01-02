import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostTranscriptRow } from "@codeterm/chat-core";
import { __setInvokeForTest } from "../../lib/bridge";
import {
  canDismissSettledChatSend,
  canRetryChatSend,
  deliveryPresentation,
  deliveryState,
  type DeliverySend,
} from "./chatDeliveryModel";
import { SETTLED_SEND_MAX_AGE_MS } from "./chatSendDurableModel";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { reconcileTrackedChatMessages, type ChatSendStatus } from "./chatSendStatus";
import {
  __setChatSendClockForTest,
  __setChatSendRepositoryForTest,
  ensureChatSendTabHydrated,
  forgetChatSendsInMemory,
  observeDeliveryStatus,
  readChatSends,
  reconcileDeliveryStatuses,
} from "./chatSendStore";
import { HostDeliveryProjection } from "./hostDeliveryRows";

const DAY_MS = 24 * 60 * 60 * 1000;
const TODAY_MS = Date.parse("2027-01-02T12:14:00.000Z");
const YESTERDAY_MS = Date.parse("2027-01-01T14:39:00.000Z");

const hostRow = (id: string, seq: number, timestamp: string, type: HostTranscriptRow["type"] = "assistant"): HostTranscriptRow => ({
  id,
  seq,
  type,
  content: `opaque-${id}`,
  timestamp,
});

const status = (
  tabId: string,
  sendId: string,
  correlationId: string,
  state: ChatSendStatus["state"],
  sequence: number,
  extra: Partial<ChatSendStatus> = {},
): ChatSendStatus => ({
  tab_id: tabId,
  send_id: sendId,
  correlationId,
  state,
  sequence,
  ledger_id: "daemon-ledger",
  retained_from: 140156,
  error: state === "failed" ? "opaque_failure" : null,
  ...extra,
});

test("long chat reload: stale saved held or statusless own send evicted from host ledger settles as unconfirmed in history, never waiting at the chat end", async () => {
  for (const [tabId, wireTabId] of [
    ["long-session-local", "long-session-local"],
    ["mesh:peer-air/long-session-remote", "long-session-remote"],
  ] as const) {
    let clock = TODAY_MS;
    const repository = new MemoryChatSendRepository(() => clock);
    __setChatSendClockForTest(() => clock);
    __setChatSendRepositoryForTest(repository);

    const scope = { sessionId: "session-long", nonce: "nonce-long" };
    const tailRows: HostTranscriptRow[] = [
      hostRow("recent-user", 814, "2027-01-02T12:10:00.000Z", "user"),
      hostRow("newest-tool", 815, "2027-01-02T12:12:00.000Z", "assistant"),
    ];
    const attachedTail = { rows: tailRows, phase: "attached" as const, epoch: "epoch-long", revision: 1 };

    // Yesterday's own send persisted at `held` (before the 6s later `delivered` event was missed)
    // and evicted from the daemon's retained ledger (`retained_from: 140156`).
    const staleHeld: DeliverySend = {
      id: "yesterday-held",
      correlationId: "yesterday-held-tok",
      content: "yesterday delivered prompt",
      sentAtMs: YESTERDAY_MS,
      status: status(tabId, "tx-yesterday-held", "yesterday-held-tok", "held", 135000, { retained_from: 135000 }),
    };
    // Another old own send persisted without any daemon status (window closed mid-RPC).
    const staleStatusless: DeliverySend = {
      id: "yesterday-statusless",
      correlationId: "yesterday-statusless-tok",
      content: "yesterday statusless prompt",
      sentAtMs: YESTERDAY_MS + 1_000,
    };
    const newerDelivered = status(wireTabId, "tx-newer-delivered", "newer-delivered-tok", "delivered", 140190, {
      matched_row: {
        source: {
          source_session_id: "session-long",
          record: { kind: "jsonl", incarnation: "file-1", record_start: 9000, record_row: 0 },
        },
        ordinal: 1,
      },
    });
    const waitingAgents = [1, 2, 3].map((index) =>
      status(wireTabId, `agent-wait-${index}`, `agent-wait-${index}`, "held", 140200 + index, {
        system_send: {
          content: `<domios from="tab" label="Agent${index}" tab="ag000${index}">waiting ${index}</domios>`,
          sent_at_ms: TODAY_MS - (4 - index) * 1_000,
        },
      }),
    );

    try {
      await repository.persist(tabId, undefined, staleHeld);
      await repository.persist(tabId, undefined, staleStatusless);
      await repository.persist(tabId, undefined, {
        id: "newer-delivered",
        correlationId: "newer-delivered-tok",
        content: "newer delivered prompt",
        sentAtMs: TODAY_MS - 60_000,
        status: { ...newerDelivered, tab_id: tabId },
      });
      for (const agent of waitingAgents) {
        await repository.persist(tabId, undefined, {
          id: agent.send_id,
          correlationId: agent.correlationId,
          content: agent.system_send!.content,
          sentAtMs: agent.system_send!.sent_at_ms,
          status: { ...agent, tab_id: tabId },
        });
      }

      // Cold reload: restore from IndexedDB, then reconcile against the host ledger.
      forgetChatSendsInMemory();
      await ensureChatSendTabHydrated(tabId);

      // Even before reconcile responds, a restored statusless record is uncertain (never waiting).
      const beforeReconcile = readChatSends(tabId);
      const restoredStatusless = beforeReconcile.find((send) => send.id === "yesterday-statusless")!;
      assert.equal(deliveryState(restoredStatusless), "uncertain");
      assert.equal(deliveryPresentation(restoredStatusless), "uncertain");

      __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
        if (command === "chat_send_status") return [newerDelivered, ...waitingAgents] as T;
        if (command === "chat_send_dismissals") return [] as T;
        if (command === "chat_send_queue") return { items: [], claimed: [], edits: [] } as T;
        if (command === "chat_send_admissions") {
          const tokens = (args?.clientTokens as string[] | undefined) ?? [];
          return tokens.map((correlationId) => ({ correlationId, evidence: "unknown" })) as T;
        }
        throw new Error(`unexpected command: ${command}`);
      });

      await reconcileTrackedChatMessages(tabId);
      const reconciled = readChatSends(tabId);
      const settledHeld = reconciled.find((send) => send.id === "yesterday-held")!;
      const settledStatusless = reconciled.find((send) => send.id === "yesterday-statusless")!;
      assert.equal(deliveryState(settledHeld), "uncertain");
      assert.equal(deliveryPresentation(settledHeld), "uncertain");
      assert.equal(settledHeld.status?.state, "submit_unconfirmed");
      assert.equal(canRetryChatSend(settledHeld), false);
      assert.equal(deliveryState(settledStatusless), "uncertain");
      assert.equal(canRetryChatSend(settledStatusless), false);

      // Projection: chat end equals host list end + ONLY truly waiting sends in order.
      const projection = new HostDeliveryProjection();
      const projected = projection.project(attachedTail, reconciled, scope);
      assert.deepEqual(projected.rows.map((entry) => entry.row.id), ["recent-user", "newest-tool"]);
      assert.deepEqual(
        projected.tail.map((send) => send.id),
        ["agent-wait-1", "agent-wait-2", "agent-wait-3"],
        `no old own message may appear at the end (${tabId})`,
      );
      assert.deepEqual(
        projected.history?.map((send) => send.id),
        ["yesterday-held", "yesterday-statusless"],
        "unknown outcomes keep their text in the unconfirmed history line",
      );

      // Even a SINGLE restored unconfirmed send never leaks into tail as the newest message.
      const singleProjection = new HostDeliveryProjection();
      const singleResult = singleProjection.project(attachedTail, [settledHeld], scope);
      assert.deepEqual(singleResult.tail, []);
      assert.deepEqual(singleResult.history?.map((send) => send.id), ["yesterday-held"]);

      // Both stale records are now persisted as `settled` and clear automatically once aged out.
      assert.equal((await repository.read(tabId, "yesterday-held"))?.retention, "settled");
      assert.equal((await repository.read(tabId, "yesterday-statusless"))?.retention, "settled");
      clock += SETTLED_SEND_MAX_AGE_MS;
      forgetChatSendsInMemory();
      await ensureChatSendTabHydrated(tabId);
      const afterExpiry = readChatSends(tabId);
      assert.equal(afterExpiry.some((send) => send.id === "yesterday-held"), false);
      assert.equal(afterExpiry.some((send) => send.id === "yesterday-statusless"), false);
      assert.deepEqual(
        afterExpiry.map((send) => send.id),
        ["agent-wait-1", "agent-wait-2", "agent-wait-3"],
      );
    } finally {
      __setInvokeForTest(null);
      __setChatSendClockForTest(null);
      __setChatSendRepositoryForTest(null);
      forgetChatSendsInMemory();
    }
  }
});

test("long chat reload: restored send whose delivery the host still proves settles to delivered and leaves neither tail nor history", async () => {
  const tabId = "long-session-host-proved";
  const repository = new MemoryChatSendRepository(() => TODAY_MS);
  __setChatSendClockForTest(() => TODAY_MS);
  __setChatSendRepositoryForTest(repository);

  const scope = { sessionId: "session-long", nonce: "nonce-long" };
  const attachedTail = {
    rows: [hostRow("newest-tool", 815, "2027-01-02T12:12:00.000Z")],
    phase: "attached" as const,
    epoch: "epoch-long",
    revision: 1,
  };
  const savedHeld: DeliverySend = {
    id: "yesterday-proved",
    correlationId: "yesterday-proved-tok",
    content: "yesterday proved prompt",
    sentAtMs: YESTERDAY_MS,
    status: status(tabId, "tx-yesterday-proved", "yesterday-proved-tok", "held", 135000, { retained_from: 135000 }),
  };
  const hostDelivered = status(tabId, "tx-yesterday-proved", "yesterday-proved-tok", "delivered", 135000, {
    retained_from: 140156,
    matched_row: {
      source: {
        source_session_id: "session-long",
        record: { kind: "jsonl", incarnation: "file-1", record_start: 120, record_row: 0 },
      },
      ordinal: 1,
    },
  });

  try {
    await repository.persist(tabId, undefined, savedHeld);
    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);

    // Project once BEFORE reconcile completes (matching a live reload where transcript attaches first).
    const projection = new HostDeliveryProjection();
    projection.project(attachedTail, readChatSends(tabId), scope);

    __setInvokeForTest(async <T,>(command: string) => {
      if (command === "chat_send_status") return [hostDelivered] as T;
      if (command === "chat_send_dismissals") return [] as T;
      if (command === "chat_send_queue") return { items: [], claimed: [], edits: [] } as T;
      throw new Error(`unexpected command: ${command}`);
    });
    await reconcileTrackedChatMessages(tabId);

    const [settled] = readChatSends(tabId);
    assert.equal(deliveryState(settled), "delivered");
    const afterReconcile = projection.project(attachedTail, readChatSends(tabId), scope);
    assert.deepEqual(afterReconcile.tail, [], "a restored send confirmed delivered must not stay in tail");
    assert.equal(afterReconcile.history, undefined, "a restored send confirmed delivered must not open history");
    const stored = await repository.read(tabId, "yesterday-proved");
    assert.equal(stored?.retention, "settled");
    assert.equal(stored?.send?.status?.state, "delivered");
  } finally {
    __setInvokeForTest(null);
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
    forgetChatSendsInMemory();
  }
});

test("long chat reload: stale waiting agent message is tombstoned in storage while truly waiting user and agent messages keep order", async () => {
  const tabId = "long-session-waiting-order";
  const repository = new MemoryChatSendRepository(() => TODAY_MS);
  __setChatSendClockForTest(() => TODAY_MS);
  __setChatSendRepositoryForTest(repository);

  const scope = { sessionId: "session-long", nonce: "nonce-long" };
  const attachedTail = {
    rows: [hostRow("newest-tool", 815, "2027-01-02T12:12:00.000Z")],
    phase: "attached" as const,
    epoch: "epoch-long",
    revision: 1,
  };
  const staleAgentHold = status(tabId, "stale-agent-hold", "stale-agent-hold", "held", 130000, {
    system_send: {
      content: '<domios from="tab" label="OldAgent" tab="old0001">stale</domios>',
      sent_at_ms: YESTERDAY_MS,
    },
  });
  const liveUserHold = status(tabId, "live-user-tx", "live-user-tok", "held", 140201, {
    pending_reason: "held_active_turn",
  });
  const liveAgentHold = status(tabId, "live-agent-tx", "live-agent-tx", "held", 140202, {
    system_send: {
      content: '<domios from="tab" label="LiveAgent" tab="liv0001">waiting now</domios>',
      sent_at_ms: TODAY_MS - 1_000,
    },
  });

  try {
    await repository.persist(tabId, undefined, {
      id: staleAgentHold.send_id,
      correlationId: staleAgentHold.correlationId,
      content: staleAgentHold.system_send!.content,
      sentAtMs: YESTERDAY_MS,
      status: staleAgentHold,
    });
    await repository.persist(tabId, undefined, {
      id: "live-user-bubble",
      correlationId: "live-user-tok",
      content: "waiting user message",
      sentAtMs: TODAY_MS - 2_000,
      status: liveUserHold,
    });
    await repository.persist(tabId, undefined, {
      id: liveAgentHold.send_id,
      correlationId: liveAgentHold.correlationId,
      content: liveAgentHold.system_send!.content,
      sentAtMs: TODAY_MS - 1_000,
      status: liveAgentHold,
    });

    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    __setInvokeForTest(async <T,>(command: string) => {
      if (command === "chat_send_status") return [liveUserHold, liveAgentHold] as T;
      if (command === "chat_send_dismissals") return [] as T;
      if (command === "chat_send_queue") return { items: [], claimed: [], edits: [] } as T;
      throw new Error(`unexpected command: ${command}`);
    });
    await reconcileTrackedChatMessages(tabId);

    const projected = new HostDeliveryProjection().project(attachedTail, readChatSends(tabId), scope);
    assert.deepEqual(projected.tail.map((send) => send.id), ["live-user-bubble", "live-agent-tx"]);
    assert.equal(projected.history, undefined);
    assert.equal((await repository.read(tabId, "stale-agent-hold"))?.deleted, true);

    // Second reload must not resurrect the stale agent hold even before reconcile runs.
    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    assert.deepEqual(
      readChatSends(tabId).map((send) => send.id),
      ["live-user-bubble", "live-agent-tx"],
    );
  } finally {
    __setInvokeForTest(null);
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
    forgetChatSendsInMemory();
  }
});

test("long chat reload: forgotten person failure settles as uncertain in history and live status arriving during hydration upgrades restored sends", async () => {
  const tabId = "long-session-hydration-and-failed";
  const repository = new MemoryChatSendRepository(() => TODAY_MS);
  __setChatSendClockForTest(() => TODAY_MS);
  __setChatSendRepositoryForTest(repository);

  const attachedTail = {
    rows: [hostRow("newest-tool", 815, "2027-01-02T12:12:00.000Z")],
    phase: "attached" as const,
    epoch: "epoch-long",
    revision: 1,
  };
  const forgottenFailed: DeliverySend = {
    id: "forgotten-failed",
    correlationId: "forgotten-failed-tok",
    content: "old failed prompt",
    sentAtMs: YESTERDAY_MS - DAY_MS,
    status: status(tabId, "tx-forgotten-failed", "forgotten-failed-tok", "failed", 120000),
  };
  const hydrationRaced: DeliverySend = {
    id: "raced-delivered",
    correlationId: "raced-delivered-tok",
    content: "delivered while hydrating",
    sentAtMs: YESTERDAY_MS,
    status: status(tabId, "tx-raced", "raced-delivered-tok", "held", 135001),
  };

  try {
    await repository.persist(tabId, undefined, forgottenFailed);
    await repository.persist(tabId, undefined, hydrationRaced);

    let finishHydration!: () => void;
    repository.hydrationGate = new Promise<void>((resolve) => { finishHydration = resolve; });
    forgetChatSendsInMemory();
    const hydrating = ensureChatSendTabHydrated(tabId);
    // Live delivered event arrives before IndexedDB hydration finishes.
    await observeDeliveryStatus(status(tabId, "tx-raced", "raced-delivered-tok", "delivered", 135002));
    finishHydration();
    await hydrating;

    const racedAfterHydrate = readChatSends(tabId).find((send) => send.id === "raced-delivered")!;
    assert.equal(deliveryState(racedAfterHydrate), "delivered");
    assert.equal((await repository.read(tabId, "raced-delivered"))?.retention, "settled");

    // Reconciling against an empty ledger settles the forgotten person failure to uncertain, never waiting.
    reconcileDeliveryStatuses(tabId, []);
    const settledFailed = readChatSends(tabId).find((send) => send.id === "forgotten-failed")!;
    assert.equal(settledFailed.status, undefined);
    assert.equal(deliveryState(settledFailed), "uncertain");
    assert.equal(canRetryChatSend(settledFailed), false);
    assert.equal(canDismissSettledChatSend(settledFailed), true);

    const projected = new HostDeliveryProjection().project(attachedTail, readChatSends(tabId));
    assert.deepEqual(projected.tail, []);
    assert.deepEqual(projected.history?.map((send) => send.id), ["forgotten-failed"]);
  } finally {
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
    forgetChatSendsInMemory();
  }
});
