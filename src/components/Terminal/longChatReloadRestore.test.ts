import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostTranscriptRow } from "@codeterm/chat-core";
import { __setInvokeForTest } from "../../lib/bridge";
import {
  canDismissSettledChatSend,
  canRetryChatSend,
  deliveryPresentation,
  deliveryState,
  isRestoredSendAwaitingReconcile,
  type DeliverySend,
} from "./chatDeliveryModel";
import { SETTLED_SEND_MAX_AGE_MS } from "./chatSendDurableModel";
import { MemoryChatSendRepository } from "./chatSendRepository.testSupport";
import { reconcileTrackedChatMessages, type ChatSendStatus } from "./chatSendStatus";
import {
  __setChatSendClockForTest,
  __setChatSendRepositoryForTest,
  addChatSend,
  beginChatSendRetry,
  chatSendReconcileGeneration,
  ensureChatSendTabHydrated,
  forgetChatSendsInMemory,
  isChatSendInitialReconcileComplete,
  markChatSendInitialReconcileComplete,
  observeDeliveryStatus,
  readChatSends,
  reconcileDeliveryStatuses,
  retryChatSendTabHydration,
} from "./chatSendStore";
import { HostDeliveryProjection } from "./hostDeliveryRows";

const DAY_MS = 24 * 60 * 60 * 1000;
const TODAY_MS = Date.parse("2027-01-02T12:14:00.000Z");
const YESTERDAY_MS = Date.parse("2027-01-01T14:39:00.000Z");
const TEN_DAYS_AGO_MS = TODAY_MS - 10 * DAY_MS;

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

test("long chat reload: stale saved held or statusless own send evicted from host ledger settles via explicit not_known, stops re-asking, and ages by its own time", async () => {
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

    const staleHeld: DeliverySend = {
      id: "yesterday-held",
      correlationId: "yesterday-held-tok",
      content: "yesterday delivered prompt",
      sentAtMs: YESTERDAY_MS,
      status: status(tabId, "tx-yesterday-held", "yesterday-held-tok", "held", 135000, { retained_from: 135000 }),
    };
    const staleStatusless: DeliverySend = {
      id: "yesterday-statusless",
      correlationId: "yesterday-statusless-tok",
      content: "yesterday statusless prompt",
      sentAtMs: YESTERDAY_MS + 1_000,
    };
    // A 10-day-old stuck record must settle by its own sentAtMs and expire immediately on reload.
    const agedHeld: DeliverySend = {
      id: "aged-held",
      correlationId: "aged-held-tok",
      content: "ten day old stuck prompt",
      sentAtMs: TEN_DAYS_AGO_MS,
      status: status(tabId, "tx-aged-held", "aged-held-tok", "held", 110000, { retained_from: 110000 }),
    };
    const waitingAgents = [1, 2, 3].map((index) =>
      status(wireTabId, `agent-wait-${index}`, `agent-wait-${index}`, "held", 140200 + index, {
        system_send: {
          content: `<domios from="tab" label="Agent${index}" tab="ag000${index}">waiting ${index}</domios>`,
          sent_at_ms: TODAY_MS - (4 - index) * 1_000,
        },
      }),
    );

    const admissionQueries: string[][] = [];
    try {
      await repository.persist(tabId, undefined, staleHeld);
      await repository.persist(tabId, undefined, staleStatusless);
      await repository.persist(tabId, undefined, agedHeld);
      for (const agent of waitingAgents) {
        await repository.persist(tabId, undefined, {
          id: agent.send_id,
          correlationId: agent.correlationId,
          content: agent.system_send!.content,
          sentAtMs: agent.system_send!.sent_at_ms,
          status: { ...agent, tab_id: tabId },
        });
      }

      forgetChatSendsInMemory();
      await ensureChatSendTabHydrated(tabId);
      assert.equal(isChatSendInitialReconcileComplete(tabId), false);

      __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
        if (command === "chat_send_status") return [...waitingAgents] as T;
        if (command === "chat_send_dismissals") return [] as T;
        if (command === "chat_send_queue") return { items: [], claimed: [], edits: [] } as T;
        if (command === "chat_send_admissions") {
          const tokens = (args?.clientTokens as string[] | undefined) ?? [];
          admissionQueries.push(tokens);
          return tokens.map((correlationId) => ({
            correlationId,
            evidence: "unknown",
            outcome: "not_known",
          })) as T;
        }
        throw new Error(`unexpected command: ${command}`);
      });

      await reconcileTrackedChatMessages(tabId);
      assert.equal(isChatSendInitialReconcileComplete(tabId), true);
      assert.deepEqual(
        admissionQueries,
        [["yesterday-held-tok", "yesterday-statusless-tok", "aged-held-tok"]],
      );

      // Second reconcile must NOT ask again for tokens already answered with explicit not_known.
      await reconcileTrackedChatMessages(tabId);
      assert.equal(admissionQueries.length, 1);

      const reconciled = readChatSends(tabId);
      assert.equal(reconciled.some((send) => send.id === "aged-held"), false, "10-day-old send expires immediately on its own sentAtMs");
      assert.equal((await repository.read(tabId, "aged-held"))?.deleted, true, "expired settled record is tombstoned in storage immediately");

      const settledHeld = reconciled.find((send) => send.id === "yesterday-held")!;
      const settledStatusless = reconciled.find((send) => send.id === "yesterday-statusless")!;
      assert.equal(deliveryState(settledHeld), "uncertain");
      assert.equal(deliveryPresentation(settledHeld), "uncertain");
      assert.equal(settledHeld.status?.state, "submit_unconfirmed");
      assert.equal(settledHeld.settledAtMs, YESTERDAY_MS);
      assert.equal(canRetryChatSend(settledHeld), false);
      assert.equal(deliveryState(settledStatusless), "uncertain");
      assert.equal(deliveryPresentation(settledStatusless), "uncertain");
      assert.equal(settledStatusless.settledAtMs, YESTERDAY_MS + 1_000);
      assert.equal(canRetryChatSend(settledStatusless), false);

      const projection = new HostDeliveryProjection();
      const projected = projection.project(attachedTail, reconciled, scope, undefined, true);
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
      const singleResult = new HostDeliveryProjection().project(attachedTail, [settledHeld], scope, undefined, true);
      assert.deepEqual(singleResult.tail, []);
      assert.deepEqual(singleResult.history?.map((send) => send.id), ["yesterday-held"]);

      // Yesterday's sends expire cleanly at 7 days from their own sentAtMs (6 days after today).
      clock = YESTERDAY_MS + SETTLED_SEND_MAX_AGE_MS + 2_000;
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

test("long chat reload: no paint before host answer for delivered, stale-held, truly-held, or loaded-row written sends; fresh local sends are never gated", async () => {
  const tabId = "long-session-no-flash";
  const repository = new MemoryChatSendRepository(() => TODAY_MS);
  __setChatSendClockForTest(() => TODAY_MS);
  __setChatSendRepositoryForTest(repository);

  const scope = { sessionId: "session-long", nonce: "nonce-long" };
  const loadedRow: HostTranscriptRow = {
    ...hostRow("tx-written-loaded", 814, "2027-01-02T12:11:00.000Z", "user"),
    sourceSessionId: "session-long",
  };
  const attachedTail = {
    rows: [loadedRow, hostRow("newest-tool", 815, "2027-01-02T12:12:00.000Z")],
    phase: "attached" as const,
    epoch: "epoch-long",
    revision: 1,
  };
  const deliveredMatchedRow = {
    source: {
      source_session_id: "session-long",
      record: { kind: "jsonl" as const, incarnation: "file-1", record_start: 120, record_row: 0 },
    },
    ordinal: 1,
  };

  try {
    await repository.persist(tabId, undefined, {
      id: "will-deliver",
      correlationId: "tok-will-deliver",
      content: "delivered yesterday",
      sentAtMs: YESTERDAY_MS,
      status: status(tabId, "tx-will-deliver", "tok-will-deliver", "held", 135000, { retained_from: 135000 }),
    });
    await repository.persist(tabId, undefined, {
      id: "stale-held",
      correlationId: "tok-stale-held",
      content: "evicted unknown",
      sentAtMs: YESTERDAY_MS + 1_000,
      status: status(tabId, "tx-stale-held", "tok-stale-held", "held", 135001, { retained_from: 135001 }),
    });
    await repository.persist(tabId, undefined, {
      id: "really-held",
      correlationId: "tok-really-held",
      content: "still waiting on host",
      sentAtMs: TODAY_MS - 1_000,
      status: status(tabId, "tx-really-held", "tok-really-held", "held", 140200, { pending_reason: "held_active_turn" }),
    });
    await repository.persist(tabId, undefined, {
      id: "written-loaded",
      correlationId: "tok-written-loaded",
      content: "written row already in transcript",
      sentAtMs: TODAY_MS - 60_000,
      status: status(tabId, "tx-written-loaded", "tok-written-loaded", "written", 140190),
    });

    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    // Fresh message created in THIS window before reconcile finishes must NOT be gated.
    addChatSend(tabId, { id: "fresh-here", correlationId: "tok-fresh-here", content: "just typed", sentAtMs: TODAY_MS });

    const projection = new HostDeliveryProjection();
    const beforeReconcile = projection.project(
      attachedTail,
      readChatSends(tabId),
      scope,
      undefined,
      isChatSendInitialReconcileComplete(tabId),
    );
    assert.equal(isChatSendInitialReconcileComplete(tabId), false);
    assert.deepEqual(beforeReconcile.tail.map((send) => send.id), ["fresh-here"], "only fresh local send paints before host answers");
    assert.equal(beforeReconcile.history, undefined, "no history disclosure flashes before host answers");
    assert.equal(beforeReconcile.rows[0].receipt, undefined, "loaded row shows no uncertain diamond before host answers");
    for (const send of readChatSends(tabId)) {
      if (send.restored) assert.equal(isRestoredSendAwaitingReconcile(send, false), true);
      else assert.equal(isRestoredSendAwaitingReconcile(send, false), false);
    }

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") {
        return [
          status(tabId, "tx-really-held", "tok-really-held", "held", 140200, { pending_reason: "held_active_turn" }),
          status(tabId, "tx-written-loaded", "tok-written-loaded", "delivered", 140190),
        ] as T;
      }
      if (command === "chat_send_dismissals") return [] as T;
      if (command === "chat_send_queue") return { items: [], claimed: [], edits: [] } as T;
      if (command === "chat_send_admissions") {
        const tokens = (args?.clientTokens as string[] | undefined) ?? [];
        return tokens.map((correlationId) => {
          if (correlationId === "tok-will-deliver") {
            return { correlationId, evidence: "present", outcome: "delivered", matched_row: deliveredMatchedRow };
          }
          if (correlationId === "tok-stale-held") {
            return { correlationId, evidence: "unknown", outcome: "not_known" };
          }
          return { correlationId, evidence: "present", outcome: "waiting" };
        }) as T;
      }
      throw new Error(`unexpected command: ${command}`);
    });
    await reconcileTrackedChatMessages(tabId);
    assert.equal(isChatSendInitialReconcileComplete(tabId), true);

    const afterReconcile = projection.project(
      attachedTail,
      readChatSends(tabId),
      scope,
      undefined,
      isChatSendInitialReconcileComplete(tabId),
    );
    assert.deepEqual(afterReconcile.tail.map((send) => send.id), ["really-held", "fresh-here"]);
    assert.deepEqual(afterReconcile.history?.map((send) => send.id), ["stale-held"]);
    assert.equal(afterReconcile.rows[0].receipt?.id, "written-loaded");
    assert.equal(deliveryState(afterReconcile.rows[0].receipt!), "delivered");
    const delivered = readChatSends(tabId).find((send) => send.id === "will-deliver")!;
    assert.equal(deliveryState(delivered), "delivered");
    assert.deepEqual(delivered.matchedRow, deliveredMatchedRow);
    assert.equal((await repository.read(tabId, "will-deliver"))?.retention, "settled");
  } finally {
    __setInvokeForTest(null);
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
    forgetChatSendsInMemory();
  }
});

test("long chat reload: unreachable host ends the no-flash gate by event so held stays in tail and unresolved goes to history", async () => {
  const tabId = "long-session-unreachable";
  const repository = new MemoryChatSendRepository(() => TODAY_MS);
  __setChatSendClockForTest(() => TODAY_MS);
  __setChatSendRepositoryForTest(repository);

  const attachedTail = {
    rows: [hostRow("newest-tool", 815, "2027-01-02T12:12:00.000Z")],
    phase: "attached" as const,
    epoch: "epoch-long",
    revision: 1,
  };
  try {
    await repository.persist(tabId, undefined, {
      id: "held-offline",
      correlationId: "tok-held-offline",
      content: "waiting while offline",
      sentAtMs: TODAY_MS - 1_000,
      status: status(tabId, "tx-held-offline", "tok-held-offline", "held", 140200),
    });
    await repository.persist(tabId, undefined, {
      id: "unconfirmed-offline",
      correlationId: "tok-unconfirmed-offline",
      content: "unconfirmed while offline",
      sentAtMs: YESTERDAY_MS,
      status: status(tabId, "tx-unconfirmed-offline", "tok-unconfirmed-offline", "submit_unconfirmed", 135000),
    });

    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    const projection = new HostDeliveryProjection();
    assert.deepEqual(projection.project(attachedTail, readChatSends(tabId), undefined, undefined, false).tail, []);
    assert.equal(projection.project(attachedTail, readChatSends(tabId), undefined, undefined, false).history, undefined);

    __setInvokeForTest(async () => { throw new Error("host unreachable"); });
    await assert.rejects(reconcileTrackedChatMessages(tabId), /host unreachable/);
    assert.equal(isChatSendInitialReconcileComplete(tabId), true, "failure event ends the gate without any timer");

    const afterFailure = projection.project(attachedTail, readChatSends(tabId), undefined, undefined, true);
    assert.deepEqual(afterFailure.tail.map((send) => send.id), ["held-offline"]);
    assert.deepEqual(afterFailure.history?.map((send) => send.id), ["unconfirmed-offline"]);
  } finally {
    __setInvokeForTest(null);
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
    forgetChatSendsInMemory();
  }
});

test("long chat reload: older daemon admission answer without outcome preserves old held behavior", async () => {
  const tabId = "long-session-old-daemon";
  const repository = new MemoryChatSendRepository(() => TODAY_MS);
  __setChatSendClockForTest(() => TODAY_MS);
  __setChatSendRepositoryForTest(repository);

  try {
    await repository.persist(tabId, undefined, {
      id: "old-daemon-held",
      correlationId: "tok-old-daemon-held",
      content: "held on older daemon",
      sentAtMs: YESTERDAY_MS,
      status: status(tabId, "tx-old-daemon-held", "tok-old-daemon-held", "held", 135000),
    });
    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);

    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") return [] as T;
      if (command === "chat_send_dismissals") return [] as T;
      if (command === "chat_send_queue") return { items: [], claimed: [], edits: [] } as T;
      if (command === "chat_send_admissions") {
        const tokens = (args?.clientTokens as string[] | undefined) ?? [];
        // Older daemon omits `outcome`.
        return tokens.map((correlationId) => ({ correlationId, evidence: "unknown" })) as T;
      }
      throw new Error(`unexpected command: ${command}`);
    });
    await reconcileTrackedChatMessages(tabId);
    const [send] = readChatSends(tabId);
    assert.equal(deliveryState(send), "queued");
    assert.equal(send.status?.state, "held");
    assert.equal(canRetryChatSend(send), false);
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

    const projected = new HostDeliveryProjection().project(attachedTail, readChatSends(tabId), scope, undefined, true);
    assert.deepEqual(projected.tail.map((send) => send.id), ["live-user-bubble", "live-agent-tx"]);
    assert.equal(projected.history, undefined);
    assert.equal((await repository.read(tabId, "stale-agent-hold"))?.deleted, true);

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

test("long chat reload: forgotten person failure settles as uncertain without Retry, dismissed send stays hidden, and live status during hydration upgrades restored sends", async () => {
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
    sentAtMs: YESTERDAY_MS,
    status: status(tabId, "tx-forgotten-failed", "forgotten-failed-tok", "failed", 120000),
  };
  const dismissedSend: DeliverySend = {
    id: "dismissed-send",
    correlationId: "dismissed-tok",
    content: "already dismissed",
    sentAtMs: YESTERDAY_MS,
    dismissed: true,
    status: status(tabId, "tx-dismissed", "dismissed-tok", "failed", 120001),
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
    await repository.persist(tabId, undefined, dismissedSend);
    await repository.persist(tabId, undefined, hydrationRaced);

    let finishHydration!: () => void;
    repository.hydrationGate = new Promise<void>((resolve) => { finishHydration = resolve; });
    forgetChatSendsInMemory();
    const hydrating = ensureChatSendTabHydrated(tabId);
    await observeDeliveryStatus(status(tabId, "tx-raced", "raced-delivered-tok", "delivered", 135002));
    finishHydration();
    await hydrating;

    const racedAfterHydrate = readChatSends(tabId).find((send) => send.id === "raced-delivered")!;
    assert.equal(deliveryState(racedAfterHydrate), "delivered");
    assert.equal((await repository.read(tabId, "raced-delivered"))?.retention, "settled");

    reconcileDeliveryStatuses(tabId, []);
    const settledFailed = readChatSends(tabId).find((send) => send.id === "forgotten-failed")!;
    assert.equal(settledFailed.status, undefined);
    assert.equal(deliveryState(settledFailed), "uncertain");
    assert.equal(canRetryChatSend(settledFailed), false);
    assert.equal(canDismissSettledChatSend(settledFailed), true);

    const projected = new HostDeliveryProjection().project(attachedTail, readChatSends(tabId), undefined, undefined, true);
    assert.deepEqual(projected.tail, []);
    assert.deepEqual(projected.history?.map((send) => send.id), ["forgotten-failed"]);
    assert.equal(projected.history?.some((send) => send.id === "dismissed-send"), false);
  } finally {
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
    forgetChatSendsInMemory();
  }
});

test("retried old send sorts by retriedAtMs rather than yesterday's sentAtMs", async () => {
  const tabId = "retried-old-send-date";
  const repository = new MemoryChatSendRepository(() => TODAY_MS);
  __setChatSendClockForTest(() => TODAY_MS);
  __setChatSendRepositoryForTest(repository);
  const attachedTail = {
    rows: [hostRow("newest-tool", 815, "2027-01-02T12:12:00.000Z")],
    phase: "attached" as const,
    epoch: "epoch-long",
    revision: 1,
  };
  try {
    addChatSend(tabId, { id: "yesterday-retried", correlationId: "tok-y1", content: "retried today", sentAtMs: YESTERDAY_MS });
    observeDeliveryStatus(status(tabId, "tx-y1", "tok-y1", "failed", 1));
    const retried = beginChatSendRetry(tabId, "yesterday-retried", { retriedAtMs: TODAY_MS })!;
    observeDeliveryStatus(status(tabId, "tx-y2", retried.correlationId!, "held", 2));
    addChatSend(tabId, { id: "earlier-today", correlationId: "tok-t1", content: "sent earlier today", sentAtMs: TODAY_MS - 60_000 });
    observeDeliveryStatus(status(tabId, "tx-t1", "tok-t1", "held", 3));

    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    const projected = new HostDeliveryProjection().project(attachedTail, readChatSends(tabId), undefined, undefined, true);
    assert.deepEqual(
      projected.tail.map((send) => send.id),
      ["earlier-today", "yesterday-retried"],
      "retried old send sorts after earlier today's send using retriedAtMs",
    );
    const tailRetried = projected.tail[1]!;
    assert.equal(tailRetried.retriedAtMs ?? tailRetried.sentAtMs, TODAY_MS);
  } finally {
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
    forgetChatSendsInMemory();
  }
});

test("long chat reload: fresh failure of old restored hold ages from now, single failed stays in tail, gate checks generation, and young foreign prep ignores not_known", async () => {
  const tabId = "long-session-narrow-rules";
  const repository = new MemoryChatSendRepository(() => TODAY_MS);
  __setChatSendClockForTest(() => TODAY_MS);
  __setChatSendRepositoryForTest(repository);

  const attachedTail = {
    rows: [hostRow("newest-tool", 815, "2027-01-02T12:12:00.000Z")],
    phase: "attached" as const,
    epoch: "epoch-long",
    revision: 1,
  };
  try {
    // 1. An 8-day-old restored held send that freshly fails TODAY must NOT expire immediately,
    //    and as a single failed send it stays visible in tail with Retry.
    await repository.persist(tabId, undefined, {
      id: "old-held-fresh-fail",
      correlationId: "tok-old-held-fresh-fail",
      content: "held for eight days then failed today",
      sentAtMs: TODAY_MS - 8 * DAY_MS,
      status: status(tabId, "tx-old-held-fail", "tok-old-held-fresh-fail", "held", 100),
    });
    // 2. A brand-new preparing send from another window (500ms old, no status, never admitted).
    await repository.persist(tabId, undefined, {
      id: "young-foreign-prep",
      correlationId: "tok-young-foreign-prep",
      content: "preparing in window A",
      sentAtMs: TODAY_MS - 500,
    });

    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    const beforeResetGen = chatSendReconcileGeneration(tabId);
    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    // Stale generation from before reset cannot open the new generation's gate.
    markChatSendInitialReconcileComplete(tabId, beforeResetGen);
    assert.equal(isChatSendInitialReconcileComplete(tabId), false);

    // Live failure arrives today for the 8-day-old held send.
    observeDeliveryStatus(status(tabId, "tx-old-held-fail", "tok-old-held-fresh-fail", "failed", 101, {
      error: "launch_ended_before_write",
    }));
    const failedToday = readChatSends(tabId).find((send) => send.id === "old-held-fresh-fail")!;
    assert.equal(deliveryState(failedToday), "failed");
    assert.equal(failedToday.settledAtMs, TODAY_MS, "fresh failure of a restored hold ages from today");
    assert.equal(canRetryChatSend(failedToday), true);

    // Reconcile returns not_known for the young foreign preparing send.
    __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>) => {
      if (command === "chat_send_status") {
        return [status(tabId, "tx-old-held-fail", "tok-old-held-fresh-fail", "failed", 101, {
          error: "launch_ended_before_write",
        })] as T;
      }
      if (command === "chat_send_dismissals") return [] as T;
      if (command === "chat_send_queue") return { items: [], claimed: [], edits: [] } as T;
      if (command === "chat_send_admissions") {
        const tokens = (args?.clientTokens as string[] | undefined) ?? [];
        return tokens.map((correlationId) => ({ correlationId, evidence: "absent", outcome: "not_known" })) as T;
      }
      throw new Error(`unexpected command: ${command}`);
    });
    await reconcileTrackedChatMessages(tabId);
    assert.equal(isChatSendInitialReconcileComplete(tabId), true);

    const youngPrep = readChatSends(tabId).find((send) => send.id === "young-foreign-prep")!;
    assert.equal(youngPrep.admissionSettled, undefined, "young foreign prep is not settled by not_known");
    assert.equal(youngPrep.requestUncertain, undefined, "young foreign prep record stays untouched");
    assert.equal(deliveryState(youngPrep), "uncertain", "not shown as waiting after gate");

    // Single reloaded failed send stays visible in tail with Retry; young prep stays in history (not tail).
    const singleFailedView = new HostDeliveryProjection().project(attachedTail, [failedToday], undefined, undefined, true);
    assert.deepEqual(singleFailedView.tail.map((send) => send.id), ["old-held-fresh-fail"]);
    assert.equal(singleFailedView.history, undefined);
    const youngPrepView = new HostDeliveryProjection().project(attachedTail, [youngPrep], undefined, undefined, true);
    assert.deepEqual(youngPrepView.tail, []);
    assert.deepEqual(youngPrepView.history?.map((send) => send.id), ["young-foreign-prep"]);

    // Verify retryChatSendTabHydration resets gate when recovering from hydration error.
    const failingRepo = new MemoryChatSendRepository(() => TODAY_MS);
    failingRepo.hydrateTab = async () => ({ records: [], state: "error", rowsRead: 0 });
    __setChatSendRepositoryForTest(failingRepo);
    await reconcileTrackedChatMessages("retry-gate-tab");
    assert.equal(isChatSendInitialReconcileComplete("retry-gate-tab"), true);
    failingRepo.hydrateTab = async () => ({ records: [], state: "ready", rowsRead: 0 });
    await retryChatSendTabHydration("retry-gate-tab");
    assert.equal(isChatSendInitialReconcileComplete("retry-gate-tab"), false, "retryTabHydration re-arms the gate");
  } finally {
    __setInvokeForTest(null);
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
    forgetChatSendsInMemory();
  }
});

test("long chat reload: dirty second pass does not hold the no-flash gate closed after the first complete answer", async () => {
  const tabId = "long-session-dirty-gate";
  const repository = new MemoryChatSendRepository(() => TODAY_MS);
  __setChatSendClockForTest(() => TODAY_MS);
  __setChatSendRepositoryForTest(repository);

  const attachedTail = {
    rows: [hostRow("newest-tool", 815, "2027-01-02T12:12:00.000Z")],
    phase: "attached" as const,
    epoch: "epoch-long",
    revision: 1,
  };
  const liveHold = status(tabId, "tx-dirty-held", "tok-dirty-held", "held", 140300, { pending_reason: "held_active_turn" });

  let statusReads = 0;
  let releaseFirstStatus!: () => void;
  let firstStatusStarted!: () => void;
  let releaseSecondStatus!: () => void;
  let secondStatusStarted!: () => void;
  const firstStatusGate = new Promise<void>((resolve) => { releaseFirstStatus = resolve; });
  const firstStarted = new Promise<void>((resolve) => { firstStatusStarted = resolve; });
  const secondStatusGate = new Promise<void>((resolve) => { releaseSecondStatus = resolve; });
  const secondStarted = new Promise<void>((resolve) => { secondStatusStarted = resolve; });

  try {
    await repository.persist(tabId, undefined, {
      id: "dirty-held-bubble",
      correlationId: "tok-dirty-held",
      content: "waiting while busy events arrive",
      sentAtMs: TODAY_MS - 1_000,
      status: liveHold,
    });
    forgetChatSendsInMemory();
    await ensureChatSendTabHydrated(tabId);
    assert.equal(isChatSendInitialReconcileComplete(tabId), false);

    __setInvokeForTest(async <T,>(command: string) => {
      if (command === "chat_send_status") {
        statusReads += 1;
        if (statusReads === 1) {
          firstStatusStarted();
          await firstStatusGate;
          return [liveHold] as T;
        }
        secondStatusStarted();
        await secondStatusGate;
        return [liveHold] as T;
      }
      if (command === "chat_send_dismissals") return [] as T;
      if (command === "chat_send_queue") return { items: [], claimed: [], edits: [] } as T;
      throw new Error(`unexpected command: ${command}`);
    });

    const firstRun = reconcileTrackedChatMessages(tabId);
    await firstStarted;
    // An event arrives during the first read, marking the in-flight run dirty.
    const dirtyJoin = reconcileTrackedChatMessages(tabId);
    assert.equal(dirtyJoin, firstRun);
    assert.equal(isChatSendInitialReconcileComplete(tabId), false);

    // Finish the first complete answer while the second dirty pass is blocked in flight.
    releaseFirstStatus();
    await secondStarted;
    assert.equal(statusReads, 2);
    assert.equal(isChatSendInitialReconcileComplete(tabId), true, "gate opens after the first complete answer even while dirty pass runs");

    const projection = new HostDeliveryProjection();
    const painted = projection.project(
      attachedTail,
      readChatSends(tabId),
      undefined,
      undefined,
      isChatSendInitialReconcileComplete(tabId),
    );
    assert.deepEqual(painted.tail.map((send) => send.id), ["dirty-held-bubble"]);

    releaseSecondStatus();
    await firstRun;
  } finally {
    releaseFirstStatus();
    releaseSecondStatus();
    __setInvokeForTest(null);
    __setChatSendClockForTest(null);
    __setChatSendRepositoryForTest(null);
    forgetChatSendsInMemory();
  }
});
